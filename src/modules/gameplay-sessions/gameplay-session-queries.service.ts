import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type {
  GameplaySessionParticipants,
  GameplaySessions,
  UserProfiles,
} from 'src/infra/appwrite/appwrite.d';
import { QueryGameplaySessionDto } from './dto/query-gameplay-session.dto';
import { withoutPrivateSessionFields } from './gameplay-session.rules';

const UPCOMING_STATUSES = ['scheduled', 'active'];
const PAST_STATUSES = ['completed', 'cancelled'];
const MAX_RELATED_SESSIONS = 500;

@Injectable()
export class GameplaySessionQueriesService {
  private static readonly DB_ID = 'app';
  private static readonly SESSIONS_TABLE = 'gameplay_sessions';
  private static readonly PARTICIPANTS_TABLE = 'gameplay_session_participants';

  constructor(private readonly appwrite: Appwrite) {}

  /**
   * Listagem paginada de `/sessions`. `when` separa próximas (agendadas e em
   * andamento, da mais próxima para a mais distante) de passadas (concluídas e
   * canceladas, da mais recente para a mais antiga). Sem `when`, mantém o
   * recorte anterior de cada tipo para clientes antigos.
   */
  async listSessions(userId: string, query: QueryGameplaySessionDto) {
    const profile = await this.getProfileByUserId(userId);
    const { page, limit, offset } = this.pagination(query);
    const type = query.type ?? 'public';
    const statuses = this.statusesFor(query.when);
    const descending = query.when === 'past';
    let rows: GameplaySessions[] = [];
    let total = 0;

    if (type === 'public' || type === 'hosted' || type === 'all') {
      let visibility: string;
      if (type === 'hosted') {
        visibility = Query.equal('hostProfileId', profile.$id);
      } else if (type === 'public') {
        visibility = Query.equal('privacy', 'public');
      } else {
        // Públicas de todos + privadas em que participo. As privadas entram
        // por id (no máximo 100, as mais próximas do recorte pedido).
        const privateIds = this.sortByStart(
          (await this.relatedSessions(profile.$id, ['confirmed'], true)).filter(
            (session) =>
              session.privacy === 'closed' &&
              this.matches(session, statuses ?? UPCOMING_STATUSES, query.gameId),
          ),
          descending,
        )
          .slice(0, 100)
          .map((session) => session.$id);
        visibility = privateIds.length
          ? Query.or([
              Query.equal('privacy', 'public'),
              Query.equal('$id', privateIds),
            ])
          : Query.equal('privacy', 'public');
      }
      const statusFilter =
        statuses ?? (type === 'hosted' ? null : UPCOMING_STATUSES);
      const response =
        await this.appwrite.tablesDB.listRows<GameplaySessions>({
          databaseId: GameplaySessionQueriesService.DB_ID,
          tableId: GameplaySessionQueriesService.SESSIONS_TABLE,
          queries: [
            visibility,
            ...(statusFilter ? [Query.equal('status', statusFilter)] : []),
            ...(query.gameId ? [Query.equal('gameId', query.gameId)] : []),
            descending
              ? Query.orderDesc('scheduledAt')
              : Query.orderAsc('scheduledAt'),
            Query.limit(limit),
            Query.offset(offset),
          ],
        });
      rows = response.rows;
      total = response.total;
    } else {
      // Recortes por vínculo do perfil: carregados por id e paginados aqui.
      const candidates = await this.relatedSessions(
        profile.$id,
        type === 'invites' ? ['invited'] : ['confirmed'],
        type === 'my_sessions' || type === 'private',
      );
      const filtered = this.sortByStart(
        candidates.filter((session) => {
          if (type === 'joined' && session.hostProfileId === profile.$id) {
            return false;
          }
          if (type === 'private' && session.privacy !== 'closed') return false;
          return this.matches(session, statuses, query.gameId);
        }),
        descending,
      );
      total = filtered.length;
      rows = filtered.slice(offset, offset + limit);
    }

    return {
      total,
      page,
      limit,
      hasMore: offset + rows.length < total,
      rows: await Promise.all(
        rows.map((session) => this.enrichSummary(session, profile.$id)),
      ),
    };
  }

  /**
   * Próximas Jogatinas públicas (agendadas e em andamento) para a página do
   * jogo. Aberto a visitantes; com login, inclui o status de quem consulta.
   */
  async listPublicUpcoming(
    userId: string | undefined,
    query: Pick<QueryGameplaySessionDto, 'gameId' | 'page' | 'limit'>,
  ) {
    const { page, limit, offset } = this.pagination(query);
    const profile = userId ? await this.findProfileByUserId(userId) : null;
    const response = await this.appwrite.tablesDB.listRows<GameplaySessions>({
      databaseId: GameplaySessionQueriesService.DB_ID,
      tableId: GameplaySessionQueriesService.SESSIONS_TABLE,
      queries: [
        Query.equal('privacy', 'public'),
        Query.equal('status', UPCOMING_STATUSES),
        ...(query.gameId ? [Query.equal('gameId', query.gameId)] : []),
        Query.orderAsc('scheduledAt'),
        Query.limit(limit),
        Query.offset(offset),
      ],
    });
    return {
      total: response.total,
      page,
      limit,
      hasMore: offset + response.rows.length < response.total,
      rows: await Promise.all(
        response.rows.map((session) =>
          this.enrichSummary(session, profile?.$id),
        ),
      ),
    };
  }

  async getSessionById(userId: string, sessionId: string) {
    const profile = await this.getProfileByUserId(userId);
    const session = await this.getSession(sessionId);
    const participants =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionQueriesService.DB_ID,
        tableId: GameplaySessionQueriesService.PARTICIPANTS_TABLE,
        queries: [Query.equal('sessionId', sessionId), Query.limit(100)],
      });
    const current = participants.rows.find(
      (row) => row.profileId === profile.$id,
    );

    if (
      session.privacy === 'closed' &&
      session.hostProfileId !== profile.$id &&
      (!current ||
        !['pending', 'invited', 'confirmed'].includes(current.status))
    ) {
      throw new ForbiddenException('Você não tem acesso a esta Jogatina');
    }

    const [host, enrichedParticipants] = await Promise.all([
      this.getProfileById(session.hostProfileId),
      Promise.all(
        participants.rows.map(async (participant) => ({
          ...participant,
          profile: this.publicProfile(
            await this.getProfileById(participant.profileId),
          ),
        })),
      ),
    ]);

    // O link de voz é só de quem vai jogar: anfitrião e confirmados.
    const canSeeVoice =
      session.hostProfileId === profile.$id || current?.status === 'confirmed';
    return {
      ...withoutPrivateSessionFields(session),
      ...(canSeeVoice ? { voiceUrl: session.voiceUrl ?? null } : {}),
      host: this.publicProfile(host),
      myParticipantStatus: current?.status,
      participants: enrichedParticipants,
    };
  }

  /** Conteúdo seguro para a rota pública e para SSR de links compartilhados. */
  async getPublicSessionById(userId: string | undefined, sessionId: string) {
    const session = await this.getSession(sessionId);
    if (session.privacy !== 'public') {
      throw new NotFoundException('Jogatina não encontrada');
    }

    const participants =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionQueriesService.DB_ID,
        tableId: GameplaySessionQueriesService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', sessionId),
          Query.equal('status', 'confirmed'),
          Query.limit(100),
        ],
      });
    const profile = userId ? await this.getProfileByUserId(userId) : null;
    const current = profile
      ? await this.findParticipant(sessionId, profile.$id)
      : undefined;
    const [host, enrichedParticipants] = await Promise.all([
      this.getProfileById(session.hostProfileId),
      Promise.all(
        participants.rows.map(async (participant) => ({
          ...participant,
          profile: this.publicProfile(
            await this.getProfileById(participant.profileId),
          ),
        })),
      ),
    ]);

    // Nunca inclui o link de voz: esta resposta é renderizada no servidor.
    return {
      ...withoutPrivateSessionFields(session),
      host: this.publicProfile(host),
      myParticipantStatus: current?.status,
      participants: enrichedParticipants,
    };
  }

  private async enrichSummary(session: GameplaySessions, profileId?: string) {
    const [host, current] = await Promise.all([
      this.getProfileById(session.hostProfileId),
      profileId ? this.findParticipant(session.$id, profileId) : null,
    ]);
    return {
      ...withoutPrivateSessionFields(session),
      host: this.publicProfile(host),
      myParticipantStatus: current?.status,
    };
  }

  private pagination(query: { page?: number; limit?: number }) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 20)));
    return { page, limit, offset: (page - 1) * limit };
  }

  private statusesFor(when: QueryGameplaySessionDto['when']) {
    if (when === 'upcoming') return UPCOMING_STATUSES;
    if (when === 'past') return PAST_STATUSES;
    return null;
  }

  private matches(
    session: GameplaySessions,
    statuses: string[] | null,
    gameId?: string,
  ) {
    if (statuses && !statuses.includes(session.status)) return false;
    return !gameId || session.gameId === gameId;
  }

  private sortByStart(sessions: GameplaySessions[], descending: boolean) {
    return [...sessions].sort((a, b) => {
      const diff =
        new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime();
      return (descending ? -diff : diff) || a.$id.localeCompare(b.$id);
    });
  }

  /**
   * Jogatinas ligadas ao perfil por participação (nos status pedidos) e, se
   * pedido, por serem organizadas por ele. Limitado a
   * `MAX_RELATED_SESSIONS` vínculos para manter a consulta previsível.
   */
  private async relatedSessions(
    profileId: string,
    statuses: string[],
    includeHosted: boolean,
  ) {
    const ids = new Set<string>();
    const relations = await this.pageAll<GameplaySessionParticipants>(
      GameplaySessionQueriesService.PARTICIPANTS_TABLE,
      [Query.equal('profileId', profileId), Query.equal('status', statuses)],
    );
    relations.forEach((row) => ids.add(row.sessionId));
    const sessions = new Map<string, GameplaySessions>();
    if (includeHosted) {
      const hosted = await this.pageAll<GameplaySessions>(
        GameplaySessionQueriesService.SESSIONS_TABLE,
        [Query.equal('hostProfileId', profileId)],
      );
      hosted.forEach((session) => sessions.set(session.$id, session));
    }
    const missing = [...ids].filter((id) => !sessions.has(id));
    for (let index = 0; index < missing.length; index += 100) {
      const chunk = missing.slice(index, index + 100);
      const response =
        await this.appwrite.tablesDB.listRows<GameplaySessions>({
          databaseId: GameplaySessionQueriesService.DB_ID,
          tableId: GameplaySessionQueriesService.SESSIONS_TABLE,
          queries: [Query.equal('$id', chunk), Query.limit(chunk.length)],
        });
      response.rows.forEach((session) => sessions.set(session.$id, session));
    }
    return [...sessions.values()];
  }

  private async pageAll<T extends Models.Row>(
    tableId: string,
    queries: string[],
  ): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | undefined;
    while (rows.length < MAX_RELATED_SESSIONS) {
      const batch = await this.appwrite.tablesDB.listRows<T>({
        databaseId: GameplaySessionQueriesService.DB_ID,
        tableId,
        queries: [
          ...queries,
          Query.orderAsc('$id'),
          Query.limit(100),
          ...(cursor ? [Query.cursorAfter(cursor)] : []),
        ],
      });
      rows.push(...batch.rows);
      if (batch.rows.length < 100) break;
      cursor = batch.rows.at(-1)?.$id;
    }
    return rows.slice(0, MAX_RELATED_SESSIONS);
  }

  private async findProfileByUserId(userId: string) {
    const result = await this.appwrite.tablesDB.listRows<UserProfiles>({
      databaseId: 'app',
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    return result.rows[0] ?? null;
  }

  private publicProfile(profile: UserProfiles | null) {
    return profile
      ? {
          $id: profile.$id,
          gamertag: profile.gamertag,
          avatarUrl: profile.avatarUrl,
        }
      : null;
  }

  private async getProfileByUserId(userId: string): Promise<UserProfiles> {
    const result = await this.appwrite.tablesDB.listRows<UserProfiles>({
      databaseId: 'app',
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    if (!result.rows.length)
      throw new NotFoundException('Perfil do usuário não encontrado');
    return result.rows[0];
  }

  private async getProfileById(
    profileId: string,
  ): Promise<UserProfiles | null> {
    try {
      return await this.appwrite.tablesDB.getRow<UserProfiles>({
        databaseId: 'app',
        tableId: 'user_profiles',
        rowId: profileId,
      });
    } catch {
      return null;
    }
  }

  private async getSession(sessionId: string) {
    try {
      return await this.appwrite.tablesDB.getRow<GameplaySessions>({
        databaseId: 'app',
        tableId: 'gameplay_sessions',
        rowId: sessionId,
      });
    } catch {
      throw new NotFoundException('Jogatina não encontrada');
    }
  }

  private async findParticipant(sessionId: string, profileId: string) {
    const result =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: 'app',
        tableId: 'gameplay_session_participants',
        queries: [
          Query.equal('sessionId', sessionId),
          Query.equal('profileId', profileId),
          Query.limit(1),
        ],
      });
    return result.rows[0] ?? null;
  }
}
