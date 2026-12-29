import { describe, expect, it } from 'vitest';

import { identifyCaller } from '../callerIdentity.js';

describe('identifyCaller', () => {
  it.each([
    'Example Alerts',
    'Example Alerts — High Risk',
    'Example Alerts — Speculative',
    '  EXAMPLE   Alerts —  speculative ',
    'Example Alerts - high-risk',
    'Example-Alerts–High Risk',
    'ExampleAlerts High Risk',
  ])('takes "%s" for the same Caller, without the risk label', (name) => {
    expect(identifyCaller(name)).toMatchObject({ nameKey: 'examplealerts', isTest: false });
  });

  it.each([
    ['Example Alerts', null],
    ['Example Alerts — High Risk', 'High Risk'],
    ['example alerts high-risk', 'High Risk'],
    ['Example Alerts — Speculative', 'Speculative'],
    ['Example Alerts — High Risk (Testing)', 'High Risk'],
  ])('reads the risk label of "%s"', (name, riskLabel) => {
    expect(identifyCaller(name)?.riskLabel).toBe(riskLabel);
  });

  it.each([
    ['Example Alerts — High Risk', false],
    ['Example Alerts (High Risk)', true],
    ['Example Alerts — High Risk — Speculative', true],
  ])('says whether the label of "%s" is still in the name', (name, isLabelInName) => {
    expect(identifyCaller(name)?.isLabelInName).toBe(isLabelInName);
  });

  it('shows the name as sent, without the label', () => {
    expect(identifyCaller('Example Alerts — High Risk')?.displayName).toBe('Example Alerts');
  });

  it.each(['Example Bot', 'Example', 'Example Alerts Nonspeculative'])('keeps "%s" apart from Example Alerts', (name) => {
    expect(identifyCaller(name)?.nameKey).not.toBe('examplealerts');
  });

  it.each(['High Risk', 'Speculative'])('keeps a name that is only a label: %s', (name) => {
    expect(identifyCaller(name)?.displayName).toBe(name);
  });

  it.each(['Example Alerts (Testing)', 'Example Alerts (Testing) — High Risk', 'Example Alerts — High Risk (Testing)', 'TEST Example Alerts', 'Example Test2'])(
    'marks "%s" as a test feed, never as the real Caller',
    (name) => {
      expect(identifyCaller(name)?.isTest).toBe(true);
      expect(identifyCaller(name)?.nameKey).not.toBe('examplealerts');
    }
  );

  it.each(['Latest Example', 'Testament Example', 'Contest Example', 'Backtest Example', 'ExampleTest'])('does not take "%s" for a test feed', (name) => {
    expect(identifyCaller(name)?.isTest).toBe(false);
  });

  it.each([null, '', '   ', ' — ', 'x'.repeat(201)])('names no one from %j', (name) => {
    expect(identifyCaller(name)).toBeNull();
  });
});
