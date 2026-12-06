/*
 * Mounts the chat application. The theme provider owns light, dark and system modes;
 * the document title and route progress follow whichever page is active.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from './theme.tsx';
import { App } from './app.tsx';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing');
createRoot(container).render(
  <React.StrictMode>
    <AppThemeProvider>
      <App />
    </AppThemeProvider>
  </React.StrictMode>,
);
