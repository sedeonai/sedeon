import React from 'react';
import ReactDOM from 'react-dom/client';
// No external CDN is called — the fonts are in the bundle, so self-hosted installs and internal networks work too.
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { ConfigProvider, App as AntApp } from 'antd';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { uiTheme } from './theme';
import { App } from './App';
import { retryUnlessClientError } from './listError';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: retryUnlessClientError } },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider theme={uiTheme}>
      <AntApp>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '') || '/'}>
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
);
