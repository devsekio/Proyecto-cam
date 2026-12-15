import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CameraPage } from './pages/CameraPage';
import { ControlPage } from './pages/ControlPage';
import { ObsViewPage } from './pages/ObsViewPage';

interface BoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  public state: BoundaryState = { error: null };

  public static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Proyecto-Cam] Error de interfaz:', error, info);
  }

  public render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="dashboard">
          <div className="launch-shell">
            <div className="launch-card">
              <h2>Ocurrió un problema inesperado en la ventana</h2>
              <p className="launch-sub">{this.state.error.message}</p>
              <button
                className="btn primary"
                onClick={() => {
                  this.setState({ error: null });
                  window.location.reload();
                }}
              >
                Reintentar ahora
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/control';

  let page: ReactNode;
  if (pathname === '/cam') {
    page = <CameraPage />;
  } else if (pathname === '/obs') {
    page = <ObsViewPage />;
  } else {
    page = <ControlPage />;
  }

  return <AppErrorBoundary>{page}</AppErrorBoundary>;
}
