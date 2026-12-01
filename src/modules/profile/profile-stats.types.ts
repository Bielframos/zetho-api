/**
 * Contrato público das estatísticas pessoais.
 * O frontend espelha estes tipos em `core/profile/stats/profile-stats.types.ts`;
 * mudanças devem ser aditivas.
 *
 * Fonte dos dados: registros atuais (`z_entries_read`, exceto lista de
 * desejos) e avaliações (`ratings`) do perfil. A anotação pessoal
 * (`z_entry_notes`) nunca é lida aqui.
 */

export type StatsEntryStatus = 'completed' | 'playing' | 'backlog' | 'dropped';

/** Até onde a leitura foi: bibliotecas acima do teto recebem um recorte. */
export interface StatsCoverage {
  /** Registros lidos (no máximo `entryLimit`). */
  entriesRead: number;
  /** Avaliações lidas (no máximo `ratingLimit`). */
  ratingsRead: number;
  entryLimit: number;
  ratingLimit: number;
  /**
   * `true` quando o teto foi atingido: os números consideram apenas os
   * registros atualizados mais recentemente (e as avaliações mais recentes).
   */
  partial: boolean;
}

export interface StatsGenre {
  id: string;
  slug: string;
  name: string;
  count: number;
}

export interface StatsPlatform {
  /** `$id` de `game_platforms` ou `legacy:<nome>` para o campo antigo. */
  key: string;
  name: string;
  count: number;
}

export interface ProfileStatsResponse {
  profile: { id: string; gamertag: string };
  generatedAt: string;
  coverage: StatsCoverage;
  totals: {
    /** Jogos na biblioteca (zerados, jogando, na biblioteca e dropados). */
    games: number;
    completed: number;
    playing: number;
    backlog: number;
    dropped: number;
    /** Soma do tempo jogado informado, em minutos. */
    playtimeMinutes: number;
    /** Jogos com tempo jogado informado. */
    gamesWithPlaytime: number;
    replays: number;
  };
  /** Jogos zerados por ano de conclusão, do mais recente ao mais antigo. */
  completedByYear: { year: number; count: number }[];
  /** Zerados sem data de conclusão nem data de status: fora dos recortes por ano. */
  undatedCompleted: number;
  /** Gêneros mais frequentes entre os jogos zerados, jogando ou dropados. */
  topGenres: StatsGenre[];
  /** Plataformas mais usadas entre os jogos zerados, jogando ou dropados. */
  topPlatforms: StatsPlatform[];
  ratings: {
    count: number;
    /** Média com duas casas; `null` sem avaliações. */
    average: number | null;
    /** Sempre as dez notas possíveis (0,5 a 5), inclusive as com zero. */
    distribution: { value: number; count: number }[];
  };
  /** Tipos de conclusão informados nos jogos zerados. */
  completionTypes: { type: string; count: number }[];
}
