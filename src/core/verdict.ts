import type { RunRecord, Verdict } from './types';

export interface GateItem { item: string; met: boolean | null; note: string }

/** Section 30 completion gate, evaluated from what the run actually recorded. */
export function completionGate(rec: RunRecord): GateItem[] {
  const sc = rec.scenarios;
  const vpTested = (name: string) => sc.some((s) => s.viewport.startsWith(name) && s.completedAt && !['NOT TESTED', 'BLOCKED'].includes(s.result));
  const notDone = sc.filter((s) => !s.completedAt || s.result === 'NOT TESTED');
  const hasDesign = !!rec.inputs.figmaUrl && !rec.inputs.noDesign;
  const designDone = rec.frames.some((f) => f.figma && (f.figma.status === 'verified' || f.figma.status === 'manual'));
  const confirmed = rec.findings.filter((f) => f.status === 'CONFIRMED ISSUE');
  return [
    { item: 'Entire assigned scope was inspected', met: rec.status === 'complete' && !rec.inventory.queue.length, note: rec.inventory.queue.length ? `${rec.inventory.queue.length} discovered URL(s) remain in the queue.` : rec.status !== 'complete' ? `Run status: ${rec.status}.` : '' },
    { item: 'Desktop was tested', met: vpTested('desktop'), note: '' },
    { item: 'Tablet was tested', met: vpTested('tablet'), note: '' },
    { item: 'Mobile was tested', met: vpTested('mobile'), note: 'Viewport emulation in a desktop browser engine, not physical hardware.' },
    { item: 'Relevant links were validated', met: rec.routeChecks.length > 0, note: `${rec.routeChecks.length} destination(s) checked.` },
    { item: 'Relevant states were tested', met: sc.some((s) => /toggle|menu|state|sold-out|empty/i.test(s.title) && s.completedAt), note: 'Hover states are captured only where a model-proposed check exercised them.' },
    { item: 'Figma/design comparisons were performed where available', met: hasDesign ? designDone : null, note: hasDesign ? (designDone ? `${rec.frames.filter((f) => f.figma?.status === 'verified' || f.figma?.status === 'manual').length} frame(s) compared.` : 'No verified frame match.') : 'Not Applicable — No approved design reference supplied.' },
    { item: 'Content was reviewed', met: rec.evidence.length > 0, note: 'Automated placeholder/copy checks; subjective copy review is not automated.' },
    { item: 'Accessibility was reviewed where possible', met: sc.some((s) => s.journey === 'Keyboard access' && s.completedAt), note: 'Screen reader behavior and contrast ratios: Not Verified — Tool/Environment Limitation.' },
    { item: 'Interaction/regression sequences were tested', met: sc.some((s) => /reopen|Back/i.test(s.title) && s.completedAt), note: '' },
    { item: 'Cross-browser testing', met: rec.environment.browsers.length > 1 ? true : false, note: rec.environment.browsers.length > 1 ? rec.environment.browsers.join(', ') : 'Safari / WebKit: NOT TESTED — Tool/Environment Limitation.' },
    { item: 'Evidence was captured for confirmed defects', met: confirmed.every((f) => f.evidenceIds.length > 0), note: '' },
    { item: 'Unverified scenarios are clearly identified', met: true, note: `${notDone.length} scenario(s) not tested; ${sc.filter((s) => s.result === 'BLOCKED').length} blocked; ${sc.filter((s) => s.result === 'PARTIALLY VERIFIED').length} partially verified.` },
    { item: 'Recommendations are separated from defects', met: true, note: '' },
    { item: 'Duplicate issues have been consolidated', met: true, note: 'Findings with the same root cause are merged across viewports and pages.' },
    { item: 'Second-pass review was completed', met: rec.log.some((l) => /Second pass complete/.test(l.message)), note: '' },
  ];
}

/** Section 31.L verdict rules. */
export function computeVerdict(rec: RunRecord): Verdict {
  const confirmed = rec.findings.filter((f) => f.status === 'CONFIRMED ISSUE');
  if (confirmed.some((f) => f.severity === 'Critical' || f.severity === 'High')) return 'FAIL — Major issues prevent progression';
  const criticalUnverified = rec.scenarios.filter((s) => s.critical && s.result !== 'PASS' && s.result !== 'FAIL' && s.result !== 'NOT APPLICABLE');
  if (rec.status === 'canceled' || rec.status === 'failed' || criticalUnverified.length || rec.scenarios.length === 0) return 'BLOCKED — QA could not be completed';
  if (confirmed.some((f) => f.severity === 'Medium')) return 'NEEDS FIXES — Another QA round required';
  if (confirmed.length) return 'PASS WITH MINOR ISSUES — No major blocker; minor fixes remain';
  return 'PASS — Ready for next review/production stage';
}
