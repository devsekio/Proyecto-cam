import { CameraPage } from './pages/CameraPage';
import { ControlPage } from './pages/ControlPage';
import { ObsViewPage } from './pages/ObsViewPage';

export function App() {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/control';

  if (pathname === '/cam') {
    return <CameraPage />;
  }

  if (pathname === '/obs') {
    return <ObsViewPage />;
  }

  return <ControlPage />;
}
