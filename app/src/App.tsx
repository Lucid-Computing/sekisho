// The shell: the top bar, then the page (#/). Two screens of depth sit behind it: one withdrawal's details
// (#/pass/<id>) and the recorded runs (#/runs). Their look is in ui/legacy.css, scoped under class "legacy".
import { useEffect } from 'react';
import { ActionsProvider } from './state/actions';
import { ClockProvider } from './state/clock';
import { ProverProvider } from './state/prover';
import { SessionProvider } from './state/session';
import { useRoute } from './router';
import { ConnectDialog } from './ui/Wallet';
import { Page } from './page/Page';
import { TopBar } from './page/TopBar';
import { AboutScreen } from './screens/About';
import { InspectorScreen } from './screens/Inspector';
import { ScenariosScreen } from './screens/Scenarios';

export function App() {
  const route = useRoute();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route]);
  return (
    <ProverProvider>
      <SessionProvider>
        <ClockProvider>
          <ActionsProvider>
            <TopBar />
            <ConnectDialog />
            {route.screen === 'home' && <Page />}
            {route.screen !== 'home' && (
              <div className="legacy legacy-page">
                <main id="main" tabIndex={-1}>
                  <div className="wrap">
                    {route.screen === 'pass' && <InspectorScreen id={route.id} />}
                    {route.screen === 'runs' && <ScenariosScreen />}
                    {route.screen === 'about' && <AboutScreen />}
                  </div>
                </main>
              </div>
            )}
          </ActionsProvider>
        </ClockProvider>
      </SessionProvider>
    </ProverProvider>
  );
}
