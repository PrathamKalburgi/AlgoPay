import { useState, useEffect } from "react";
import Navbar from "./components/Navbar";
import Landing from "./pages/LandingPage";
import Demo from "./pages/DemoPage";
import Dashboard from "./pages/DashboardPage";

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

export default function App() {
  const route = useRoute();
  const [network, setNetwork] = useState(import.meta.env.VITE_ALGO_NETWORK || "");
  const [landingHeaderTheme, setLandingHeaderTheme] = useState("light");

  useEffect(() => {
    fetch(`${API}/dashboard/stats`)
      .then((r) => r.json())
      .then((d) => {
        if (d?.network) setNetwork(d.network);
      })
      .catch(() => {});
  }, []);

  const page = route.startsWith("#/dashboard")
    ? "dashboard"
    : route.startsWith("#/demo")
      ? "demo"
      : "landing";

  const activeHeaderTheme = page === "landing" ? landingHeaderTheme : "light";

  return (
    <>
      <Navbar page={page} network={network} headerTheme={activeHeaderTheme} />
      {page === "landing" && <Landing onHeaderThemeChange={setLandingHeaderTheme} />}
      {page === "demo" && <Demo />}
      {page === "dashboard" && <Dashboard />}
    </>
  );
}
