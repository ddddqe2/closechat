/*
 * Administration-wide feedback channel. Every page uses the same Fluent Toaster so a
 * rejected request is visible even when the field-level message is below the fold.
 */
import { useCallback } from 'react';
import { Toast, ToastBody, ToastTitle, useToastController } from '@fluentui/react-components';

export const ADMIN_TOASTER_ID = 'closechat-admin-toaster';

export function useAdminToast() {
  const { dispatchToast } = useToastController(ADMIN_TOASTER_ID);
  const error = useCallback((title: string, body?: string) => {
    dispatchToast(
      <Toast><ToastTitle>{title}</ToastTitle>{body ? <ToastBody>{body}</ToastBody> : null}</Toast>,
      { intent: 'error', timeout: 6000 },
    );
  }, [dispatchToast]);
  const success = useCallback((title: string, body?: string) => {
    dispatchToast(
      <Toast><ToastTitle>{title}</ToastTitle>{body ? <ToastBody>{body}</ToastBody> : null}</Toast>,
      { intent: 'success', timeout: 4000 },
    );
  }, [dispatchToast]);
  return { error, success };
}

