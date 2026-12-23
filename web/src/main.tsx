import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { AuthProvider } from './lib/auth.tsx';
import { registerServiceWorker } from './lib/offline.ts';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';

createRoot(document.getElementById('root')!).render(<AuthProvider><App /></AuthProvider>);
registerServiceWorker();
