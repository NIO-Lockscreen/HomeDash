// Sofia's tasks in work hours go on the work calendar too.
//
// A task that names Sofia (namesSofia: the word Sofia, Sofias or Sofia's in
// its title, place or note) and is added to the family calendar is put on both
// calendars when it falls in work hours: Monday to Friday, with some of it
// between 08:00 and 16:00 organizer time (Oslo). A task with no end counts at
// its start, so one at 16:00 is outside and one at 15:30 is in. A yearly task
// is left alone: it falls on another weekday every year, and is mostly a
// birthday.
//
// Only when the task is added: moving it back to Family afterwards sticks, and
// no task already in the calendar is moved. A task added to the work calendar
// stays there. It goes for every way in: the wall, the phone, the admin page,
// the AI link and an approved calendar suggestion.
//
// The wall has a copy, sofiaJoinsWork in index.html, so the task it shows at
// once is the one the server stores. scripts/test-ai.mjs fails if the two
// copies' hours differ: change both together.
import { namesSofia, zonedParts, organizerTimeZone } from './_ai-calendar.js';

export const WORK_HOURS = { from: '08:00', to: '16:00' };
const WORK_DAYS = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

function minutesOf(clock) {
  const [hours, minutes] = clock.split(':').map(Number);
  return hours * 60 + minutes;
}

// Whether a task's time touches work hours on a weekday. Only its first day
// counts; a task running past midnight runs to the end of that day.
export function inWorkHours(event, timeZone = organizerTimeZone()) {
  const start = new Date(event?.start);
  if (!event?.start || Number.isNaN(start.getTime())) return false;
  const from = zonedParts(start, timeZone);
  if (!WORK_DAYS.has(from.weekday)) return false;
  const startMinute = from.hour * 60 + from.minute;
  let endMinute = startMinute;
  const end = new Date(event?.end);
  if (event?.end && !Number.isNaN(end.getTime()) && end > start) {
    const to = zonedParts(end, timeZone);
    const sameDay = to.year === from.year && to.month === from.month && to.day === from.day;
    endMinute = sameDay ? to.hour * 60 + to.minute : 24 * 60;
  }
  // A task with no length is a moment: it counts while it is inside the hours.
  return startMinute < minutesOf(WORK_HOURS.to)
    && Math.max(endMinute, startMinute + 1) > minutesOf(WORK_HOURS.from);
}

export function sofiaJoinsWork(event, timeZone = organizerTimeZone()) {
  return namesSofia(event)
    && String(event?.repeat || 'none') !== 'yearly'
    && inWorkHours(event, timeZone);
}

// The calendar a task being added goes on: the one it was sent with, except
// that a family task of Sofia's in work hours goes on both.
export function scopeForNewTask(scope, event, timeZone = organizerTimeZone()) {
  return scope === 'family' && sofiaJoinsWork(event, timeZone) ? 'both' : scope;
}
