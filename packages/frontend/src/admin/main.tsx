/*
 * Mounts the administration console on its own origin. It shares theme and layout
 * primitives with the chat client but never the chat stores, routes or socket.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../theme.tsx';
import { AdminApp } from './admin-app.tsx';
import { Toaster } from '@fluentui/react-components';
import { ADMIN_TOASTER_ID } from './admin-toast.tsx';
import '../styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing');
createRoot(container).render(
  <React.StrictMode>
    <AppThemeProvider>
      <><Toaster toasterId={ADMIN_TOASTER_ID} position="top-end" /><AdminApp /></>
    </AppThemeProvider>
  </React.StrictMode>,
);
