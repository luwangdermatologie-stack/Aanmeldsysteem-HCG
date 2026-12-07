import React, { Component, ErrorInfo, ReactNode } from "react";

interface Props {
  children?: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
  }

  public state: State = {
    hasError: false,
    error: null
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Uncaught error:", error, errorInfo);
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div style={{ 
          padding: "40px", 
          backgroundColor: "#fff0f0", 
          color: "#d00000", 
          fontFamily: "system-ui, sans-serif",
          minHeight: "100vh",
          border: "10px solid #d00000"
        }}>
          <h1 style={{ fontSize: "2rem", marginBottom: "1rem" }}>⚠️ Applicatie Fout</h1>
          <p>Er is een onverwachte fout opgetreden. Neem een screenshot van onderstaande tekst en stuur deze naar de ontwikkelaar.</p>
          <pre style={{ 
            whiteSpace: "pre-wrap", 
            backgroundColor: "#fff",
            padding: "1rem",
            border: "1px solid #ffcccc",
            marginTop: "1rem",
            fontSize: "14px",
            overflowX: "auto"
          }}>
            {this.state.error?.toString()}
          </pre>
          <pre style={{ 
            whiteSpace: "pre-wrap", 
            backgroundColor: "#fff",
            padding: "1rem",
            border: "1px solid #ffcccc",
            marginTop: "1rem",
            fontSize: "12px",
            overflowX: "auto"
          }}>
            {this.state.error?.stack}
          </pre>
          <div style={{ marginTop: "20px", display: "flex", gap: "10px" }}>
            <button 
              onClick={() => window.location.reload()}
              style={{
                padding: "10px 20px",
                backgroundColor: "#0071E3",
                color: "white",
                border: "none",
                borderRadius: "8px",
                cursor: "pointer",
                fontWeight: "bold"
              }}
            >
              Opnieuw proberen
            </button>
            <button 
              onClick={async () => {
                try {
                  localStorage.clear();
                } catch {}
                try {
                  if ('serviceWorker' in navigator) {
                    const regs = await navigator.serviceWorker.getRegistrations();
                    await Promise.all(regs.map(r => r.unregister().catch(() => {})));
                  }
                  if ('caches' in window) {
                    const keys = await caches.keys();
                    await Promise.all(keys.map(k => caches.delete(k).catch(() => {})));
                  }
                } catch {}
                try {
                  const url = new URL(window.location.href);
                  url.searchParams.set('_hcg_r', String(Date.now()));
                  window.location.replace(url.toString());
                } catch {
                  window.location.reload();
                }
              }}
              style={{
                padding: "10px 20px",
                backgroundColor: "#64748b",
                color: "white",
                border: "none",
                borderRadius: "8px",
                cursor: "pointer",
                fontWeight: "bold"
              }}
            >
              Cache Wissen &amp; Herladen
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default ErrorBoundary;
