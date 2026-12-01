import type { Logger } from '@nestjs/common';
import { ID } from 'node-appwrite';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { UserProfiles } from 'src/infra/appwrite/appwrite.d';
import { isNotificationAllowed } from '../notifications/notification-preferences';

/**
 * Envio imediato de e-mail das Jogatinas pelo Appwrite Messaging. Falhas são
 * registradas e não interrompem o fluxo que originou o aviso. Nenhum e-mail é
 * agendado: lembretes são disparados pelo ciclo de vida no momento certo, o
 * que permite não avisar quem saiu ou foi removido.
 */
export async function sendGameplaySessionEmail(
  appwrite: Appwrite,
  logger: Logger,
  target: Pick<UserProfiles, '$id' | 'userId'>,
  subject: string,
  htmlContent: string,
): Promise<boolean> {
  if (!target.userId) return false;
  // Preferência "Jogatinas por e-mail" do destinatário.
  if (
    !(await isNotificationAllowed(
      appwrite.tablesDB,
      target.$id,
      'sessions',
      'email',
    ))
  )
    return false;
  try {
    await appwrite.messaging.createEmail(
      ID.unique(),
      subject,
      htmlContent,
      [],
      [target.userId],
      [],
      [],
      [],
      [],
      false,
      true,
    );
    return true;
  } catch (error) {
    logger.error(
      `Falha ao enviar e-mail da Jogatina para ${target.$id}`,
      error,
    );
    return false;
  }
}
