import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import App from './App.jsx';


/**
 * AlgoPay Oracle Frontend Entry Point
 *
 * Routing between the Landing Page, Demo, and Dashboard uses lightweight
 * hash-based navigation (window.location.hash and hashchange in App.jsx).
 */

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error("Failed to find the root element. Ensure index.html has <div id='root'></div>");
}

createRoot(rootElement).render(
  <StrictMode>
        <App />
  </StrictMode>
);