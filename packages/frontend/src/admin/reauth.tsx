/*
 * Single-use action tokens for sensitive administration writes. The dialog asks for the
 * password again plus a fresh TOTP code; the server binds the token to one action and
 * one target so it cannot be replayed elsewhere.
 */
import { AppDialog } from '../surface-motion.tsx';
import { useState, type ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Spinner, Text, tokens,
} from '@fluentui/react-components';
import { auditActionLabel, reauthNeedsPassword, type SensitiveAction } from '@closechat/shared/admin';
import { AdminError, adminApi } from './admin-api.ts';
import { FormError, CredentialInput } from '../ui.tsx';

export interface ActionTokenControl {
  ask: (action: SensitiveAction, targetId: string | null) => Promise<string>;
  dialog: ReactNode;
}

/** Opens the reauthentication dialog and resolves with the single-use action token. */
export function useActionToken(): ActionTokenControl {
  const [request, setRequest] = useState<{ action: SensitiveAction; targetId: string | null; resolve: (token: string) => void } | null>(null);
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  const ask = (action: SensitiveAction, targetId: string | null) => new Promise<string>((resolve) => {
    setPassword(''); setTotp(''); setProblem('');
    setRequest({ action, targetId, resolve });
  });

  const close = (token: string) => {
    request?.resolve(token);
    setRequest(null);
    setBusy(false);
  };

  const dialog = (
    <AppDialog open={request !== null} onOpenChange={(_, data) => { if (!data.open && request) close(''); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>再认证：{request ? auditActionLabel(request.action) : ''}</DialogTitle>
          <DialogContent>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (!request) return;
              setBusy(true);
              setProblem('');
              void adminApi.reauth({ password: reauthNeedsPassword(request.action) ? password : '', totp, action: request.action, target_id: request.targetId })
                .then(result => close(result.token))
                .catch((error: unknown) => {
                  setProblem(error instanceof AdminError && error.status === 401 ? '口令或动态码不正确' : error instanceof Error ? error.message : '再认证失败');
                  setBusy(false);
                });
            }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {request && reauthNeedsPassword(request.action) ? (
                  <Field label="口令" required>
                    <CredentialInput value={password} autoComplete="current-password" onChange={(_, data) => setPassword(data.value)} />
                  </Field>
                ) : null}
                <Field label="验证器动态码" required>
                  <Input value={totp} maxLength={6} inputMode="numeric" onChange={(_, data) => setTotp(data.value)} />
                </Field>
                <FormError message={problem} />
                <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>
                  该票据只对本次操作有效，5 分钟内单次使用。
                </Text>
                <DialogActions>
                  <Button appearance="secondary" type="button" onClick={() => close('')} disabled={busy}>取消</Button>
                  <Button appearance="primary" type="submit" disabled={busy} icon={busy ? <Spinner size="tiny" /> : null}>确认</Button>
                </DialogActions>
              </div>
            </form>
          </DialogContent>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
  );

  return { ask, dialog };
}


