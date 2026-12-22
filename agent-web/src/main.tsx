import React from 'react';
import ReactDOM from 'react-dom/client';
// The fonts are in the console bundle (no external CDN is called — self-hosted installs, internal networks, privacy). Both are SIL OFL 1.1.
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { ConfigProvider, App as AntApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { uiTheme } from './theme';
import { App } from './App';
import { ConsentGate, isConsentPath } from './Consent';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: false, retry: false } },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider theme={uiTheme}>
      <AntApp>
        <QueryClientProvider client={queryClient}>
          {isConsentPath(window.location.pathname) ? <ConsentGate /> : <App />}
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
);
