import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

/**
 * The browser entry point.
 *
 * The stylesheet is imported here so its load is part of the module graph the
 * bundler sees, rather than something it has to find on its own.
 */
const container = document.getElementById('root');

if (!container) {
  throw new Error('The root element is missing from index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
