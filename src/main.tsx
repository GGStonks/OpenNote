import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';
import { loadSettings } from './settings';
import { applyTheme } from './theme';
import { startGlassButtons } from './components/elastic';
import { startPopMotion } from './components/popMotion';

// Before the first render, so the app never flashes the wrong theme.
applyTheme(loadSettings().theme);
startPopMotion();
startGlassButtons();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
