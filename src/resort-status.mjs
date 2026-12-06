const statuses = ['closed', 'open', 'hold', 'scheduled', 'closed_corrected', 'open_corrected', 'groomed', 'partial', 'partial_corrected', 'unknown'];

export function parseResortStatus(text, map) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  const value = (prefix) => lines.find((line) => line.startsWith(prefix))?.slice(1) ?? '';
  const updatedSeconds = Number(value('t'));
  if (!Number.isFinite(updatedSeconds) || updatedSeconds <= 0 || updatedSeconds > 8.64e12) return null;

  const generations = lines.filter((line) => line.startsWith('n')).flatMap((line) => line.slice(1).split(',')).filter(Boolean);
  const matchedVersion = generations.includes(map.generation);
  const liftTimes = value('s').match(/.{4}/g) ?? [];
  const partialRuns = value('p').match(/.{6}/g) ?? [];

  function statusEntries(prefix, features) {
    const codes = [...value(prefix)].filter((code) => /^[0-9]$/.test(code));
    const namesMatch = matchedVersion && features.length === codes.length;
    return codes.map((code, index) => ({
      index,
      id: namesMatch ? features[index].properties.slopes_id ?? null : null,
      name: namesMatch ? features[index].properties.name ?? null : null,
      status: statuses[Number(code)],
    }));
  }

  const lifts = statusEntries('l', map.mappedLifts).map((lift, index) => {
    const time = liftTimes[index];
    return time && /^(?:[01]\d|2[0-3])[0-5]\d$/.test(time) && ['open', 'scheduled', 'open_corrected'].includes(lift.status)
      ? { ...lift, expectedChangeLocal: `${time.slice(0, 2)}:${time.slice(2)}` }
      : lift;
  });
  let nextPartial = 0;
  const trails = statusEntries('r', map.runs).map((trail) => {
    if (trail.status !== 'partial' && trail.status !== 'partial_corrected') return trail;
    const position = partialRuns[nextPartial++];
    return position && /^\d{6}$/.test(position) ? {
      ...trail,
      partialRange: { start: Number(position.slice(0, 3)) / 100, end: Number(position.slice(3)) / 100 },
    } : trail;
  });
  return { updatedAt: new Date(updatedSeconds * 1000).toISOString(), lifts, trails, gates: statusEntries('g', map.gates) };
}
