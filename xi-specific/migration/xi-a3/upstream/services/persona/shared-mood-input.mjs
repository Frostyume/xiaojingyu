// Project a reflection over multiple conversations into a shared emotional signal.
// A mixed digest cannot establish which conversation owns any returned free text.
export function sharedMoodInput(input = {}) {
  const result = {};
  if (Array.isArray(input.events)) {
    result.events = input.events.slice(0, 3)
      .filter(event => event && [event.what, event.cause].some(value => typeof value === 'string' && value.trim()))
      .map(event => ({
        what: '情绪变化',
        intensity: Number.isFinite(event.intensity) ? event.intensity : 1,
        valence: event.valence === 'negative' ? 'negative' : 'positive',
        arousal: ['up', 'down'].includes(event.arousal) ? event.arousal : 'none'
      }));
  }
  if (input.mood && typeof input.mood === 'object') {
    result.mood = {
      valence: Number.isFinite(input.mood.valence) ? input.mood.valence : 0,
      arousal: Number.isFinite(input.mood.arousal) ? input.mood.arousal : 0
    };
  }
  if (Number.isFinite(input.energy)) result.energy = input.energy;
  else if (input.energy && ['up', 'down'].includes(input.energy.direction) && Number.isFinite(input.energy.intensity)) {
    result.energy = {direction: input.energy.direction, intensity: input.energy.intensity};
  }
  return result;
}
