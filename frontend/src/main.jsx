import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import App from './App.jsx';
import { AlgoWalletProvider } from './lib/wallet.jsx';

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error("Failed to find the root element. Ensure index.html has <div id='root'></div>");
}

createRoot(rootElement).render(
  <StrictMode>
    <AlgoWalletProvider>
      <App />
    </AlgoWalletProvider>
  </StrictMode>
);
