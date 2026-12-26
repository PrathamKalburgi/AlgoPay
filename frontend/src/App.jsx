import { useState, useEffect } from "react";
import Navbar    from "./components/Navbar";
import Landing   from "./pages/LandingPage";
import Demo      from "./pages/DemoPage";
import Dashboard from "./pages/DashboardPage";

function useRoute() {
  const [r, set] = useState(location.hash || "#/");
  useEffect(() => {
    const h = () => { set(location.hash || "#/"); window.scrollTo(0,0); };
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  return r;
}

export default function App() {
  const route = useRoute();
  const page  = route.startsWith("#/dashboard") ? "dashboard"
              : route.startsWith("#/demo")       ? "demo"
              : "landing";

  return (
    <>
      <Navbar page={page} />
      {page === "landing"   && <Landing />}
      {page === "demo"      && <Demo />}
      {page === "dashboard" && <Dashboard />}
    </>
  );
}
