import { useAtomValue } from 'jotai';
import type { ReactNode } from 'react';

import { OnDeviceRuntimeScope } from '../../on-device/runtime/OnDeviceProvider';
import { RouteErrorScreen } from '@shell/navigation/RouteErrorScreen';
import { ProfileRouteContent } from '@shell/navigation/ProfileRouteBoundary';
import { useDisableDrawerSwipe } from '@shell/navigation/useDrawerSwipe';
import { localProfileAvailableAtom } from '@shell/state/bridge/atoms';
import { localRuntimeAtom } from '@shell/state/local/atoms';

/**
 * Hosts an On this iPhone Settings page on the runtime owned by the shell's local runtime host.
 * Accessible from Settings regardless of which profile's chat is currently open.
 */
export function LocalSettingsRoute({ children }: { children: ReactNode }) {
  useDisableDrawerSwipe();
  const available = useAtomValue(localProfileAvailableAtom);
  const runtime = useAtomValue(localRuntimeAtom);
  return (
    <ProfileRouteContent>
      {!available ? (
        <RouteErrorScreen
          title="On this iPhone is unavailable"
          message="Local models need the DapperCode iPhone app. Your desktop profiles are unchanged."
        />
      ) : runtime ? (
        <OnDeviceRuntimeScope runtime={runtime}>{children}</OnDeviceRuntimeScope>
      ) : null}
    </ProfileRouteContent>
  );
}
