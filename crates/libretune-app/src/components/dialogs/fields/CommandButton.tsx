import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertTriangle } from 'lucide-react';
import { useToast } from '../../../contexts/ToastContext';
import { useChannels } from '../../../stores/realtimeStore';
import type { DialogComponent } from '../types';
import { useDialogValueSource } from '../DialogValueSource';

// Settings key for command warning preference
const COMMAND_WARNINGS_DISABLED_KEY = 'libretune_command_warnings_disabled';

/// Renders a controller-command button. Sends `comp.command` to the ECU via
/// `execute_controller_command`, optionally gated behind a one-time warning.
/// Output-test commands must not trigger a full tune sync.
export function CommandButton({
  comp,
  context,
}: {
  comp: DialogComponent;
  context: Record<string, number>;
}) {
  const readOnly = !!useDialogValueSource()?.readOnly;
  const enabledCondition = comp.enabled_condition || comp.condition;
  const liveNames = useMemo(() => {
    const src = `${enabledCondition ?? ''} ${comp.label ?? ''}`;
    return [...new Set(Array.from(src.matchAll(/\b([A-Za-z_]\w*)\b/g), (m) => m[1]))];
  }, [enabledCondition, comp.label]);
  const live = useChannels(liveNames);
  const merged = useMemo(() => ({ ...context, ...live }), [context, live]);
  const conditionKey = JSON.stringify([enabledCondition, merged]);
  const [conditionResult, setConditionResult] = useState<{
    key: string;
    enabled: boolean;
  } | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [showWarning, setShowWarning] = useState(false);
  const [warningsDisabled, setWarningsDisabled] = useState(false);
  const [displayLabel, setDisplayLabel] = useState(comp.label ?? '');
  const { showToast } = useToast();
  const currentConditionRef = useRef({ expression: enabledCondition, context: merged });
  currentConditionRef.current = { expression: enabledCondition, context: merged };
  const closeBehaviorRef = useRef({
    command: comp.command,
    behavior: comp.on_close_behavior,
    enabledCondition,
    context: merged,
  });
  closeBehaviorRef.current = {
    command: comp.command,
    behavior: comp.on_close_behavior,
    enabledCondition,
    context: merged,
  };
  const closeEffectGeneration = useRef(0);

  // Many INI-defined "buttons" are actually live status readouts (no
  // `command`, a label like "{ bitStringValue(stftStateList, 2) }"). Without
  // this they rendered the raw braced expression text instead of the
  // evaluated state — evaluate_string_expression passes plain labels through
  // unchanged, so this is safe to run on every label.
  useEffect(() => {
    if (!comp.label) {
      setDisplayLabel('');
      return;
    }
    Promise.resolve(
      invoke<string>('evaluate_string_expression', { expression: comp.label, context: merged }),
    )
      .then((label) => setDisplayLabel(typeof label === 'string' ? label : comp.label ?? ''))
      .catch((err) => {
        console.error('Error evaluating command button label:', err);
        setDisplayLabel(comp.label ?? '');
      });
  }, [comp.label, merged]);

  // Load warning preference from localStorage
  useEffect(() => {
    const saved = localStorage.getItem(COMMAND_WARNINGS_DISABLED_KEY);
    if (saved === 'true') {
      setWarningsDisabled(true);
    }
  }, []);

  // Evaluate enable condition
  useEffect(() => {
    const { expression, context: evaluationContext } = currentConditionRef.current;
    if (!expression) return;

    let cancelled = false;
    Promise.resolve(
      invoke<boolean>('evaluate_expression', {
        expression,
        context: evaluationContext,
      }),
    )
      .then((enabled) => {
        if (!cancelled) setConditionResult({ key: conditionKey, enabled });
      })
      .catch((err) => {
        console.error('Error evaluating command button condition:', err);
        if (!cancelled) setConditionResult({ key: conditionKey, enabled: false });
      });

    return () => {
      cancelled = true;
    };
  }, [conditionKey]);

  useEffect(() => {
    const generation = ++closeEffectGeneration.current;
    return () => {
      // Deferring one microtask avoids firing during React StrictMode's
      // development-only effect cleanup/remount cycle.
      queueMicrotask(() => {
        if (closeEffectGeneration.current !== generation) return;
        const { command, behavior, enabledCondition: expression, context: evaluationContext } =
          closeBehaviorRef.current;
        if (!command || !behavior) return;

        void (async () => {
          let shouldExecute = true;
          if (behavior !== 'ClickOnClose') {
            const enabled = expression
              ? await invoke<boolean>('evaluate_expression', {
                  expression,
                  context: evaluationContext,
                })
              : true;
            shouldExecute =
              behavior === 'ClickOnCloseIfEnabled' ? enabled : !enabled;
          }
          if (shouldExecute) {
            await invoke('execute_controller_command', { commandName: command });
          }
        })().catch((err) => {
          console.error('Failed to execute controller command on dialog close:', err);
        });
      });
    };
  }, []);

  const isEnabled =
    !enabledCondition ||
    (conditionResult?.key === conditionKey && conditionResult.enabled);

  const executeCommand = async () => {
    if (!comp.command || isExecuting) return;

    setIsExecuting(true);
    try {
      // Add a client-side timeout so UI doesn't stay stuck on "Executing..." forever
      const timeoutMs = 20000; // 20 seconds
      await Promise.race([
        invoke('execute_controller_command', { commandName: comp.command }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Command timed out')), timeoutMs)),
      ]);

      showToast(`${displayLabel || comp.command} sent to ECU`, 'success');
    } catch (err) {
      console.error('Command execution failed:', err);
      alert(`Command failed: ${err}`);
    } finally {
      setIsExecuting(false);
    }
  };

  const handleClick = () => {
    if (!isEnabled || isExecuting) return;

    if (comp.confirm_message && !window.confirm(comp.confirm_message)) return;

    // Show warning on first use if not disabled
    if (!warningsDisabled) {
      setShowWarning(true);
    } else {
      executeCommand();
    }
  };

  const handleWarningConfirm = (disableWarnings: boolean) => {
    setShowWarning(false);
    if (disableWarnings) {
      setWarningsDisabled(true);
      localStorage.setItem(COMMAND_WARNINGS_DISABLED_KEY, 'true');
    }
    executeCommand();
  };

  const isAbortAction =
    comp.label?.toLowerCase().includes('abort') ||
    comp.command?.toLowerCase().includes('cancel');

  return (
    <>
      <div
        className={`command-button-field${isAbortAction ? ' command-button-field--full-row' : ''}`}
      >
        <button
          className={`command-button ${isExecuting ? 'executing' : ''}`}
          onClick={handleClick}
          disabled={!isEnabled || isExecuting || readOnly}
        >
          {isExecuting ? 'Executing...' : displayLabel}
        </button>
      </div>

      {showWarning && (
        <div className="command-warning-overlay" onClick={() => setShowWarning(false)}>
          <div className="command-warning-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={20} aria-hidden /> Controller Command Warning
            </h3>
            <p>
              This button sends raw commands directly to the ECU.
              These commands bypass normal memory synchronization and may:
            </p>
            <ul>
              <li>Cause the ECU tune to become out of sync</li>
              <li>Activate outputs (injectors, coils, etc.)</li>
              <li>Alter ECU behavior unexpectedly</li>
            </ul>
            <p>Only proceed if you understand what this command does.</p>

            <div className="command-warning-buttons">
              <button onClick={() => setShowWarning(false)}>Cancel</button>
              <button onClick={() => handleWarningConfirm(false)}>Execute Once</button>
              <button onClick={() => handleWarningConfirm(true)} className="danger">
                Always Allow
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
