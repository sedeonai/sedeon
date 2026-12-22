import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Spin } from 'antd';
import { setAuthToken } from './auth';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window { google?: any }
}

const GIS_SRC = 'https://accounts.google.com/gsi/client';

function loadGis(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve();
    const existing = document.querySelector(`script[src="${GIS_SRC}"]`) as HTMLScriptElement | null;
    if (existing) { existing.addEventListener('load', () => resolve()); return; }
    const s = document.createElement('script');
    s.src = GIS_SRC; s.async = true; s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('failed to load Google script'));
    document.head.appendChild(s);
  });
}

export function GoogleButton({ onLoggedIn }: { onLoggedIn: () => void }) {
  const { message } = AntApp.useApp();
  const ref = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await fetch('/api/auth/google/config').then(r => r.json()) as { enabled: boolean; client_id: string };
        if (cancelled) return;
        if (!cfg.enabled || !cfg.client_id) { setEnabled(false); return; }
        setEnabled(true);
        await loadGis();
        if (cancelled || !ref.current) return;
        window.google.accounts.id.initialize({
          client_id: cfg.client_id,
          callback: async (resp: { credential: string }) => {
            try {
              const res = await fetch('/api/auth/google', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id_token: resp.credential }),
              });
              const data = await res.json() as { token?: string; sub?: string; error?: string };
              if (!res.ok || !data.token) throw new Error(data.error || 'login failed');
              setAuthToken(data.token);
              message.success(`Signed in as ${data.sub}`);
              onLoggedIn();
            } catch (e) {
              message.error((e as Error).message || 'Google login failed');
            }
          },
        });
        window.google.accounts.id.renderButton(ref.current, {
          theme: 'filled_blue', size: 'large', width: 320, text: 'continue_with', shape: 'rectangular',
        });
        setReady(true);
      } catch {
        if (!cancelled) setEnabled(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (enabled === false) return null;
  return (
    <div style={{ display: 'flex', justifyContent: 'center', minHeight: 40 }}>
      {!ready && <Spin size="small" />}
      <div ref={ref} />
    </div>
  );
}
