/*
 * Defines the registration contract shared by browser and API packages.
 * Database-backed invite consumption must run in the same transaction as account creation.
 */
import { z } from 'zod';
import { normalizeUsername } from './profile.ts';

export const registrationPath = '/auth/register';

export const registrationSchema = z.object({
  username: z.string().transform((value, context) => {
    const normalized = normalizeUsername(value);
    if (!normalized) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_username' });
      return z.NEVER;
    }
    return normalized;
  }),
  password: z.string().min(12, 'password_too_short').max(256, 'password_too_long'),
  confirmation: z.string().min(1, 'confirmation_required'),
  invitationCode: z.string().trim().min(12, 'invitation_required').max(256, 'invitation_invalid'),
}).strict().superRefine((value, context) => {
  if (value.password !== value.confirmation) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['confirmation'], message: 'password_mismatch' });
  }
});

export type RegistrationInput = z.infer<typeof registrationSchema>;

export type InvitationState = {
  digest: string;
  remainingUses: number;
  expiresAt: number | null;
  revokedAt: number | null;
};

export type InvitationResult = 'valid' | 'missing' | 'expired' | 'exhausted' | 'revoked';

export function inspectInvitation(invitation: InvitationState | null, now: number): InvitationResult {
  if (!invitation) return 'missing';
  if (invitation.revokedAt !== null) return 'revoked';
  if (invitation.expiresAt !== null && invitation.expiresAt <= now) return 'expired';
  if (invitation.remainingUses <= 0) return 'exhausted';
  return 'valid';
}

