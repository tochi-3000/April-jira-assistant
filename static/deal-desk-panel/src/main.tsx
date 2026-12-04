import React from 'react';
import ReactDOM from 'react-dom/client';
import { view } from '@forge/bridge';
import { App } from './App';
import './styles.css';

void view.theme.enable().catch(() => undefined);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
