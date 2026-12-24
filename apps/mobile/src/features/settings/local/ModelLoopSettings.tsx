import { useRef, useState } from 'react';

import type { LocalModelDefinition } from '../../on-device/models/types';
import { useOnDeviceSelector } from '../../on-device/runtime/OnDeviceProvider';
import type { OnDeviceRuntimeSlice } from '../../on-device/runtime/types';
import { SettingsGroup, SettingsNotice, SettingsRow } from '../SettingsList';
import { failureMessage, useLocalRuntime } from './hooks';

const PREFERENCE_SLICES: readonly OnDeviceRuntimeSlice[] = ['preferences'];

/** Recurrent compute is a model setting, not the chat's tool-round limit. */
export function ModelLoopSettings({ model }: { model: LocalModelDefinition }) {
  const runtime = useLocalRuntime();
  const loops = model.loops;
  const selected =
    useOnDeviceSelector((current) => current.modelLoopCount(model.id), PREFERENCE_SLICES) ??
    loops?.default;
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  if (!loops) {
    return null;
  }

  return (
    <>
      {error ? <SettingsNotice text={error} /> : null}
      <SettingsGroup
        title={`${model.family} loops`}
        footer={`${loops.default} is recommended. More loops use more compute and may improve reasoning. Changes apply to the next send; an active run keeps its current setting.`}
      >
        {loops.choices.map((count) => (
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
              void runtime.setModelLoopCount(model.id, count).catch((failure: unknown) => {
                if (request.current === attempt) {
                  setError(failureMessage(failure, 'Model loops could not be saved.'));
                }
              });
            }}
          />
        ))}
      </SettingsGroup>
    </>
  );
}
