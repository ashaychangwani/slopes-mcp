export function parseReplayLog(text) {
  const samples = [];
  for (const line of text.split(/\r?\n/)) {
    const columns = line.split(',');
    if (columns.length < 8 || columns.slice(0, 4).some((value) => !value.trim())) continue;
    const [seconds, latitude, longitude, altitude, heading, speed, verticalAccuracy, horizontalAccuracy] =
      columns.slice(0, 8).map((value) => value.trim() ? Number(value) : NaN);
    const time = Math.round(seconds * 1000);
    if (!Number.isFinite(time) || Math.abs(time) > 8.64e15 || !Number.isFinite(altitude)
        || !(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) continue;
    samples.push({
      time, latitude, longitude, altitude,
      heading: Number.isFinite(heading) && heading >= 0 && heading <= 360 ? heading : null,
      speed: Number.isFinite(speed) && speed >= 0 ? speed : null,
      horizontalAccuracy: Number.isFinite(horizontalAccuracy) && horizontalAccuracy >= 0 ? horizontalAccuracy : null,
      verticalAccuracy: Number.isFinite(verticalAccuracy) && verticalAccuracy >= 0 ? verticalAccuracy : null,
    });
  }
  if (!samples.length) throw new Error('Slopes Replay has no readable GPS samples.');
  return samples.sort((first, second) => first.time - second.time);
}

export function parseHeartRateLog(text) {
  const samples = [];
  for (const line of text.split(/\r?\n/)) {
    const [timestamp, bpm] = line.split(',');
    if (!timestamp?.trim() || !bpm?.trim()) continue;
    const time = Math.round(Number(timestamp) * 1000);
    const heartRateBpm = Number(bpm);
    if (Number.isFinite(time) && Math.abs(time) <= 8.64e15 && Number.isFinite(heartRateBpm) && heartRateBpm > 0) {
      samples.push({ time, heartRateBpm });
    }
  }
  if (!samples.length) throw new Error('Slopes returned no readable heart-rate samples.');
  return samples.sort((first, second) => first.time - second.time);
}

export function segmentSamples(samples, segment) {
  if (!segment.start || !segment.end) return [];
  const start = Date.parse(segment.start);
  const end = Date.parse(segment.end);
  return samples.filter(({ time }) => time >= start && time <= end);
}

export function downsample(samples, limit) {
  if (samples.length <= limit) return samples;
  if (limit === 1) return samples.slice(0, 1);
  return Array.from({ length: limit }, (_, index) => samples[Math.round(index * (samples.length - 1) / (limit - 1))]);
}

export function indexTrails(map) {
  return map.runs.flatMap(({ properties, geometries }) => {
    const name = properties.name?.trim();
    if (!name) return [];
    const lines = geometries.flatMap(({ type, coordinates }) => {
      if (!Array.isArray(coordinates)) return [];
      if (type === 'LineString') return [coordinates];
      if (type === 'MultiLineString') return coordinates.filter(Array.isArray);
      return [];
    });
    return [{ id: properties.slopes_id ?? null, name, difficulty: properties['piste:difficulty'] ?? null, lines }];
  });
}

function validCoordinate(value) {
  return Array.isArray(value) && Number.isFinite(value[0]) && Number.isFinite(value[1])
    && Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90;
}

function squaredDistance([x1, y1], [x2, y2]) {
  return (x1 - x2) ** 2 + (y1 - y2) ** 2;
}

function distanceToSegment([x, y], [[a, b], [c, d]]) {
  const dx = c - a;
  const dy = d - b;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(x - a, y - b);
  const fraction = Math.min(1, Math.max(0, ((x - a) * dx + (y - b) * dy) / lengthSquared));
  return Math.hypot(x - a - fraction * dx, y - b - fraction * dy);
}

export function matchRun(samples, trails) {
  if (!samples.length || !trails.length) return [];
  const origin = samples[0];
  const longitudeScale = 111_195 * Math.cos(origin.latitude * Math.PI / 180);
  const project = ([longitude, latitude]) => [
    (longitude - origin.longitude) * longitudeScale,
    (latitude - origin.latitude) * 111_195,
  ];

  // Space observations about 15 m apart so stationary samples cannot dominate the match.
  const route = [];
  for (const point of samples) {
    if (point.horizontalAccuracy !== null && point.horizontalAccuracy > 35) continue;
    const projected = project([point.longitude, point.latitude]);
    if (!route.length || squaredDistance(route.at(-1), projected) >= 225) route.push(projected);
  }
  if (route.length < 4) return [];

  const points = downsample(route, 100);
  const candidates = trails.map((trail) => ({
    trail,
    segments: trail.lines.flatMap((line) => line.slice(1).flatMap((end, index) => {
      const start = line[index];
      return validCoordinate(start) && validCoordinate(end) ? [[project(start), project(end)]] : [];
    })),
  }));
  const matches = new Map();
  for (const [index, point] of points.entries()) {
    const distances = new Map();
    for (const { trail, segments } of candidates) {
      let distance = distances.get(trail.name)?.distance ?? 28;
      for (const segment of segments) distance = Math.min(distance, distanceToSegment(point, segment));
      if (distance < (distances.get(trail.name)?.distance ?? 28)) distances.set(trail.name, { trail, distance });
    }
    const [closest, alternate] = [...distances.values()].sort((first, second) => first.distance - second.distance);
    if (!closest || (alternate && alternate.distance - closest.distance < 4)) continue;
    const match = matches.get(closest.trail.name) ?? { trail: closest.trail, count: 0, firstIndex: index };
    match.count += 1;
    matches.set(closest.trail.name, match);
  }

  const supported = [...matches.values()].filter(({ count }) => count >= 3 && count / points.length >= 0.12);
  const coverage = supported.reduce((sum, { count }) => sum + count, 0) / points.length;
  if (coverage < 0.4) return [];
  return supported.sort((first, second) => first.firstIndex - second.firstIndex).map(({ trail, count }) => ({
    id: trail.id,
    name: trail.name,
    difficulty: trail.difficulty,
    sampleCoverage: Math.round(100 * count / points.length) / 100,
  }));
}
