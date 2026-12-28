import { useState, useEffect } from "react";
import Navbar from "./components/Navbar";
import Footer from "./components/Footer";
import HomePage from "./pages/HomePage";
import DocsPage from "./pages/DocsPage";
import IntegrationsPage from "./pages/IntegrationsPage";
import ApiReferencePage from "./pages/ApiReferencePage";
import ExamplesPage from "./pages/ExamplesPage";
import DashboardPage from "./pages/DashboardPage";
import DemoPage from "./pages/DemoPage";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";

function useRoute() {
  const [route, setRoute] = useState(location.hash || "#/");
  useEffect(() => {
    const onHash = () => {
      setRoute(location.hash || "#/");
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return route;
}

function resolvePage(route) {
  if (route.startsWith("#/docs")) return "docs";
  if (route.startsWith("#/integrations")) return "integrations";
  if (route.startsWith("#/api")) return "api";
  if (route.startsWith("#/examples")) return "examples";
  if (route.startsWith("#/dashboard")) return "dashboard";
  if (route.startsWith("#/demo")) return "demo";
  return "home";
}

export default function App() {
  const route = useRoute();
  const [network, setNetwork] = useState(import.meta.env.VITE_ALGO_NETWORK || "");

  useEffect(() => {
    fetch(`${API}/dashboard/stats`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.network) setNetwork(d.network);
      })
      .catch(() => {});
  }, []);

  const page = resolvePage(route);

  return (
    <>
      <Navbar page={page} network={network} />
      <main id="main-content" className="ap-main" tabIndex={-1}>
        {page === "home" && <HomePage />}
        {page === "docs" && <DocsPage />}
        {page === "integrations" && <IntegrationsPage />}
        {page === "api" && <ApiReferencePage />}
        {page === "examples" && <ExamplesPage />}
        {page === "dashboard" && <DashboardPage />}
        {page === "demo" && <DemoPage />}
      </main>
      <Footer />
    </>
  );
}
