import { useRef, useState } from 'react';

import { DORY_LOOP_COUNTS } from '../../on-device/models/catalog';
import { useOnDeviceSelector } from '../../on-device/runtime/OnDeviceProvider';
import type { OnDeviceRuntimeSlice } from '../../on-device/runtime/types';
import { SettingsGroup, SettingsNotice, SettingsRow } from '../SettingsList';
import { failureMessage, useLocalRuntime } from './hooks';

const PREFERENCE_SLICES: readonly OnDeviceRuntimeSlice[] = ['preferences'];

/** Dory's recurrent compute is a model setting, not the chat's tool-round limit. */
export function DoryLoopSettings() {
  const runtime = useLocalRuntime();
  const selected = useOnDeviceSelector((current) => current.doryNumLoops(), PREFERENCE_SLICES);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  return (
    <>
      {error ? <SettingsNotice text={error} /> : null}
      <SettingsGroup
        title="Dory 2.0 loops"
        footer="2 is recommended. More loops use more compute and may improve reasoning. Changes apply to the next send; an active run keeps its current setting."
      >
        {DORY_LOOP_COUNTS.map((count) => (
          <SettingsRow
            key={count}
            label={count === 1 ? '1 loop' : `${count} loops`}
            accessory="check"
            selected={selected === count}
            onPress={() => {
              if (selected === count) {
                return;
              }
              const attempt = ++request.current;
              setError(null);
              void runtime.setDoryNumLoops(count).catch((failure: unknown) => {
                if (request.current === attempt) {
                  setError(failureMessage(failure, 'Dory loops could not be saved.'));
                }
              });
            }}
          />
        ))}
      </SettingsGroup>
    </>
  );
}
