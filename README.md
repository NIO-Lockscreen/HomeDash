# Home Organizer

A Vercel-hosted always-on home organizer with a Surface Pro display mode and a phone admin mode.

## What changed in this version

- Events/tasks are saved to Vercel Blob only.
- Repeating tasks are stored as **one master task** with a repeat rule. The app no longer needs to create many copied tasks for weekly/biweekly/yearly repeats.
- If the server is busy/offline, phone/admin changes are saved locally on the phone first and retried automatically.
- Pending saves are kept in `localStorage` until Vercel accepts them.

## Required Vercel setup

Create/connect a Vercel Blob store, then add this environment variable:

```txt
ADMIN_PIN=your_pin_here
```

Vercel Blob should provide `BLOB_READ_WRITE_TOKEN` automatically when the store is connected to the project.

Redeploy after changing environment variables.

## URLs

Display mode for the Surface Pro:

```txt
https://your-project.vercel.app/?display=1
```

Phone admin mode:

```txt
https://your-project.vercel.app/?admin=1
```

For an AI to read the calendar and Sofia's days, and add events and pictures
(see **The AI link**):

```txt
https://your-project.vercel.app/api/ai?key=<AI_API_KEY>
```

## Offline / busy-server safety

When you create, edit, complete, or delete a task from the phone, the app first stores the change on the phone in a pending queue. It then sends the change to Vercel. If Vercel is busy or the network fails, the task stays in the local queue and the app retries by itself after 15 seconds, then 30 seconds, 1, 2 and 5 minutes, and whenever the phone comes back online, the screen is tapped or the task list is refreshed. The automatic retries stop after that, because each attempt costs Blob reads; a save that is still stuck waits for the next refresh, tap or reconnect.

Open the hidden config menu by holding anywhere on the dashboard/admin screen. It shows the number of pending saves and has a retry button. It also reports tasks that are drawn on this device but that the server has not confirmed yet, so a task can no longer look saved while it is missing everywhere else. It names the app version this page is running and, when they differ, the version the server answered with — a page can sit open on the wall for days after a deploy, and "it is not doing the new thing" is usually just an old page. Reload it. If the server refused a new picture, that is reported there too, with the task it belongs to.

## How concurrent saves are kept safe

All tasks live in one shared `events.json` in Vercel Blob, so every save is a
read-modify-write of the whole file. Three things keep two devices saving at
once from erasing each other:

- **Every read is checked against the store.** The Blob URL is CDN-backed and
  the path is reused on every overwrite, so for up to a minute after a save the
  CDN can still hand back the older copy of `events.json`. A unique query string
  does **not** get past it: the Blob CDN leaves the query out of its cache key
  (measured: `?v=<random>` comes back as a cache HIT with the same age). So every
  read is compared against `head()`, which answers from the Blob API rather than
  the CDN. The byte length has to match, and so does the store's ETag (an MD5 of
  the content). Length alone used to let a same-length older copy through —
  moving a task from 10:00 to 11:00 keeps the length — and a save built on it
  silently undid that move.
- **A write is never built on a replayed copy.** If a read cannot be confirmed
  as current, the save answers `503` instead of rewriting the whole file from an
  old snapshot. That one rule prevents the worst failure this app can have:
  rewriting `events.json` without the tasks and pictures added since the copy
  was made — and it also stops a `404 Event not found` for a task that plainly
  exists, which the phone would treat as permanent and drop the edit.
- **Writes are confirmed against the store, not against a cached read.** After
  each write, `head()` is asked whether the stored file is the exact document
  just written (same byte length and same MD5 ETag). If it is, the write is
  done — no CDN read involved. Otherwise the
  document is read back, and the answer is one of three, each handled
  differently:
  - the change is there → done;
  - a **newer** document is stored without the change → another device really did
    overwrite it, so the change is re-applied on top of the winner, up to three
    times;
  - every read still answers with a copy **older** than the write → nothing has
    replaced it and only the reading side is behind. The write stands. This used
    to answer `503 "another device saved at the same time"` for a change the
    server had in fact stored, which left it queued on the phone forever, and
    every later change stuck in the queue behind it.
- **A failed read never becomes a write.** Blob trouble answers `5xx` rather
  than overwriting the file with a guess, and only genuine validation problems
  (missing title or start) answer `4xx`.
- **One stuck change does not hold up the others.** When the server refuses a
  change, the phone keeps it queued and moves on to the other tasks in the
  queue; only further saves of that same task wait for it. A genuine network
  failure still stops the pass, since nothing else would get through either.

If a task still goes missing from the server shortly after it was accepted, the
device that created it notices on its next fresh read and sends it once more.
Past a ten-minute repair window it assumes the task was deleted from another
device and stops drawing it, so a delete is never resurrected.

## Repeating tasks

Repeating tasks use these fields on the single master event:

```json
{
  "repeat": "weekly",
  "completedDates": ["2026-05-10"],
  "excludedDates": ["2026-05-17"]
}
```

The browser expands those into temporary occurrences for display only. The server keeps just the master task.

## New in cleanup/refresh version

- Event images are **no longer deleted the moment** a task is deleted or its picture replaced. The reminder cron (`/api/reminders-cron`, twice a day) sweeps images that no task has referenced for **7 days**, tracked in `home-organizer/image-sweep.json`. A picture lost to a bad save therefore stays in the Blob store for a week: find it under `home-organizer/images/` in the Vercel Blob dashboard and paste its URL into the task's image field. The sweep never deletes anything when `events.json` cannot be read, and never deletes an image uploaded less than 7 days ago.
- A device holding an older copy of a task (it marks it done, moves its date, adds a reminder) can no longer swap that task's image for the old one it remembers, or clear it. It may still set a genuinely newer upload, so a resync from that device works as before.
- Display mode loads cached tasks instantly, then performs one fresh server refresh on page boot and at midnight, and picks up changes from other devices through the version marker (see **Keeping every screen in step** below).
- Desktop admin mode shows a large **Back to normal view** button so you can return to the Surface display after editing.
- If admin and display are open in two tabs on the same device, the display tab is notified immediately after a successful save. Across different devices the version marker carries the change (see below).

## Keeping every screen in step

Every save the server confirms also rewrites a tiny marker,
`home-organizer/events-version.json`, holding the stamp of the stored task list.
Every open screen reads that marker straight off the Blob CDN every 30 seconds
(and when it wakes, comes back online, is tapped, or the camera dimmer sees
someone). Only when the marker has moved does it read `/api/events`.

Why this costs nothing against the Hobby limits:

- The marker is uploaded with a 30-day cache life, so while nothing changes the
  CDN answers from its cache and the browser gets a `304`. Blob does not bill a
  cache HIT as an operation; it only counts as a CDN request (Hobby includes a
  million a month; one screen polling every 30 seconds is about 86,000).
- Overwriting the marker purges the CDN copy, so a change reaches every screen
  within about a minute: one billed cache miss on the marker, plus one task-list
  read per screen.
- `events.json` itself keeps its short cache life on purpose. The save path reads
  it through the same CDN, and a purge that went missing must not be able to
  hold a stale copy there for a month.

The timed reads stay as a safety net, but while the marker is being read the
hourly one only actually runs every few hours, and a tap only looks at the
marker unless the last full read is more than 15 minutes old.

When the server can only get the CDN's older copy of the task list it says so
(`fresh: false`). The screen keeps what it has and asks again after 15, 30 and
60 seconds, instead of showing the old list and refusing to read again for a
minute — which is what used to make a tap right after a change on the phone
show nothing.

Every request the screens make is time-limited. One that never answered used to
leave the screen believing a refresh was still under way, and from then on it
never refreshed again until somebody reloaded it.

The marker does not exist until the first save after this is deployed. A screen
that finds it missing asks the server to create it and falls back to timed reads
for half an hour.

The wall display also reloads itself after a deploy, once it is back on the home
view and nobody has touched it for a minute, so fixes reach it without anyone
reloading it by hand. It does not do this while the page is in browser
fullscreen (double-press on the clock), since a reload would drop fullscreen;
the config menu says a reload is due instead. Fullscreen started by the browser
or a kiosk mode is not affected.

The config menu shows whether live updates are working and when the last full
read was.

## Daughter periods are shared

The blue daughter periods in the month view, and every change to them, used to
be stored only on the device they were made on, so a period moved on the phone
never reached the wall display. They are now stored in `events.json` next to the
tasks (as `daughterPeriods`), so every refresh a screen already does brings them
along without an extra Blob read, and the marker carries their changes too.

- Each edit (move, delete, reset, add) is sent as one change and applied to what
  the store holds, so edits to different periods from two screens both survive.
- Edits go through the same pending queue as task saves: shown at once, kept on
  the device until the server has them. Saving needs the admin PIN, like
  completing a task on the display.
- The first time a device loads this version, its old device-only edits are
  sent to the server once. They only fill periods the server has no entry for,
  so a screen that is reloaded days late cannot overwrite newer edits made
  elsewhere. A device without the PIN saved keeps its old edits until it has
  one.
- **Delete all tasks/events** clears tasks only; the periods are kept, and so
  are the to-do list, the notes and the stock pictures.

### The schedule

The periods start from a schedule set in `index.html` (`DAUGHTER_SCHEDULE`). A
period runs from the day Sofia comes to the day she goes back, and both days
are blue. The schedule has three parts, each covering the periods that start
from its date:

- **Until 18 November 2026**: every other Wednesday to Wednesday, counted from
  13 May 2026.
- **The agreed Christmas and New Year handovers**: 24 Nov – 1 Dec, 6–7 Dec,
  11–16 Dec, 23–27 Dec, 31 Dec – 7 Jan and 13–21 Jan.
- **From 27 January 2027**: the opposite weeks, every other Wednesday to
  Wednesday.

A change made by hand in the month view is stored against the start date the
period has in the schedule, and wins over it; **Reset to the schedule** removes
it again. A change stored against a start date the schedule no longer has is
ignored.


## Resyncing a stuck image

Sometimes one task keeps showing the calm placeholder while every other task
shows its photo. The editor has a **Resync image** button under the image field
for that. It only appears while editing a task that already exists.

What it does:

1. Takes the photo you picked in the file field. If you did not pick one, it
   downloads the photo the task currently points at, cache-busted, so it works
   from whatever Blob storage really holds right now.
2. Uploads it to `/api/upload?force=1`. A forced upload **skips the
   reuse-by-content shortcut** and writes a brand new path, so the picture comes
   back on a link nothing has cached.
3. Saves the task with the new link and waits for the server instead of handing
   the change to the background queue, then reads back what the server kept.
4. Reports one of three outcomes: confirmed, still queued (server busy — it
   retries by itself), or the server refused the link.

Why the forced upload matters: a normal upload hashes the file and reuses the
existing blob for identical bytes. Re-uploading the same photo therefore returns
the *same* URL — which is useless when the URL itself is the problem (the blob
was deleted and re-created at that path, or a CDN/browser is holding a stale copy
behind the one-year cache header). That is why uploading the same picture again
never fixed the last stuck image, and why a resync mints a fresh path.

If the stored image cannot be downloaded at all — it was deleted from Blob
storage — the button says so. Pick the photo again in the file field and resync;
that path does not depend on the dead link.

## Stock pictures

Some words come round again and again: the dentist, football practice, the
physio. A **stock word** is such a word with one or more default photos. A task
whose title names a stock word and that is saved **without** a photo of its own
is given one of that word's photos, instead of the calm placeholder. This grew
out of the fysio/lege/MR borrowing (below): those three are now simply the first
stock words, and the list is managed in the app instead of being written into
the code.

### Two libraries: family and work

The family and work mode each have their own stock pictures. A word belongs
to one library, and a task only ever takes pictures from its own calendar's:
a work task *Møte* gets the work word's photo, a family task *Møte* the
family word's, and a family task never gets a work photo. The two libraries
may even hold the same word. The words that came from fysio/lege/MR, and any
word made before there were two libraries, are family words.

- **Stock pictures** on the phone shows the library of the phone's mode: the
  family's normally, the work words (*Stock pictures · Work*) in work mode. A
  new word goes into that library, and a word never moves to the other one.
- In the task editor, the task's **Calendar** (Family / Work) decides: the stock
  row, **Pick a stock picture** and the picture a save fills in all come from
  that calendar's library, and switching it switches them.
- A task moved to the other calendar lets go of a stock picture from its old
  library on the next save (unless it was picked or framed by hand) and gets
  the new library's photo, or the placeholder.

### Managing the words

On the phone (or the desktop admin page), open **Stock pictures** under the
calendar. Every word is a tile showing its first photo; a word with several
photos looks like a small stack of prints, and a word with no photo yet is
striped. Tap a tile to open it, or **+ New word**:

- **Word**: as it is written, e.g. *Tannlege*. Matching ignores case and accents.
- **Also matches**: other ways of writing it, comma separated (*tannlegetime,
  tannpuss*). A word with a space in it matches those words in a row.
- **Count inside longer words too**: *Lege* then also catches *Tannlege*,
  *Legetime* and *Legevakt*. Words shorter than four letters never do (so *MR*
  only ever matches *MR*, *MR-time* or *MRI*), and the false friends the lege
  rule already knew (*college*, *privilege* …) never count.
- **Matches now** lists the upcoming task titles the word, as typed, would catch.
- **Photos**: up to 12 per word. **+** uploads one (optimized like any task
  photo). Tap a photo to frame it: the pan/zoom is used on every task showing
  that photo, except tasks framed by hand. **Remove photo** and **Delete word**
  ask first.

Two words of the same library may not claim the same word or alias; the app
says which word already has it.

### Which photo a task gets

- **The title decides.** A phrase match wins; otherwise the title is read from
  the left and the first word that names a stock word decides. Within that word
  an exact match beats a match inside a longer word, and a longer stock word
  beats a shorter one, so *Tannlege* picks the word *Tannlege* over *Lege* once
  both exist.
- **Of that word's photos**, a random one among those the fewest open tasks are
  showing, so two dentist visits in a row do not look the same.
- **A photo you pick always wins.** The stock picture only ever fills an empty
  slot. Upload a photo for the task and the stock picture is replaced.
- **Picked by hand.** In the task editor, under the image field, a row says
  which stock picture the task shows or will show. **Change** / **Pick a stock
  picture** lists every word's photos; one picked there belongs to that task
  whatever its title says. Moving the pan/zoom sliders on a stock picture also
  makes it the task's own framing.
- **Retitled.** A stock picture the title no longer names (*Tannlege* renamed
  *Middag*) is let go on the next save, and the slot is filled with the right
  word's photo or left to the placeholder. Never one picked or framed by hand.
- **Own photo that matches a word.** The editor offers **Add to stock**, which
  puts the task's photo into that word's photos.

### When the library changes

Every change to the library is one write, and the tasks are brought in step in
that same write:

- **A word or photo is added**: every upcoming task with no picture whose title
  names a word gets one.
- **A photo is reframed**: tasks showing it take the new framing, unless framed
  by hand.
- **A photo is removed**: tasks showing it get another photo of the word, or the
  placeholder. A task that picked or framed it by hand keeps it as its own.
- **A word is deleted**: its tasks keep their pictures, as their own.

A task somebody gave a photo of their own is never touched. Past and completed
tasks are left as they are.

### Where it is stored

The library rides in `events.json` as `stock`, next to the tasks, so every
screen gets it with the task list it already reads (no extra Blob read), and the
version marker carries its changes. A task showing a stock picture carries
`imageStockWord` (the word's id), `imageStockImageId` (which photo) and
`imageStockManual` (picked or framed by hand); like the borrow marks, they live
and die with the picture. Changes go through the same pending queue as task
saves: shown at once, kept on the phone until the server has them.

The image sweep in the reminder cron counts the stock photos as referenced, so a
library photo that no task happens to show is never deleted.

### Seeded from the fysio/lege/MR photos

Until the library is first stored, the server answers with a library made from
the old rule: the words **Fysio**, **Lege** and **MR** (*MRI* as an alias), each
holding the photos somebody once chose for such tasks (never a borrowed one,
newest first, at most 12), with the framing they were given. A kind nobody has a
photo for still gets its word, empty. The first save of any kind after this
deploy stores that library, and from then on it is edited like any other.

The rules live in `api/_stock.js` (`stockWordForTitle`, `pickStockImage`,
`isStaleStockImage`, `reconcileStockTasks`, `applyStockChange`,
`seedStockLibrary`) and are applied by `api/events.js` to whatever any device
sends. The admin page holds a copy of the matcher and the picker so a task saved
on the phone draws its stock picture straight away, and so a task saved with no
signal still gets one. Keep the two in step.

## Fysio, lege and MR tasks borrow an old photo

*Superseded by **Stock pictures** above: the server no longer lends photos
between tasks; fysio, lege and MR are stock words now. What follows still
applies to pictures that were borrowed before, and the matching rules for words
inside longer words come from here.*

The physio, the doctor and the MR scanner come round again and again, and nobody
wants to pick a photo for the twentieth one. So a task whose title names one of
these and that is saved **without** an image is given a random picture from an
older task of the **same kind**, instead of the calm placeholder.

- **Which titles count:** `fysio`, `lege` and `mr`, case and accent insensitive.
  `fysio` and `lege` count inside a longer word at either end, because that is
  how they are written down: `Fysioterapi`, `Fysioterapeut`, `Tannlege`,
  `Legetime`, `Legevakt`. A word that only happens to end in one of them
  (`college`, `privilege`) does not. `mr` is two letters, so it only ever counts
  as a word of its own — `MR`, `MR-time`, `MR undersøkelse`, and `MRI` — never
  the inside of some unrelated word, so `Mrs` and `Mormor` are left alone.
- **Kinds never lend to each other.** A fysio task is only ever given a fysio
  photo, an MR task an MR photo. If that kind has no photo yet, the task gets the
  placeholder: that is the better wrong answer. Kinds used to lend to each other
  so the first ever fysio task could show a lege photo — and that one borrowed
  photo then sat on a fysio card, was read back as a fysio photo, and was handed
  to every fysio task after it.
- **A picture you pick always wins.** The borrow only ever fills an empty slot;
  nothing decided by the upload, by the task's stored image, or by the
  stale-device rules is overruled by it.
- **Which photo:** a random one from the same kind, preferring a photo somebody
  actually chose over one that was itself borrowed, so a single picture cannot
  take over every card.
- **The framing travels with it.** Pan, zoom and the focus box come from the task
  the photo was borrowed from, which is the framing somebody once chose for that
  picture.
- **Only live links.** The picture is checked against Blob storage before it is
  handed on, so a task never inherits a dead link.
- The borrowed picture is stored on the task like any other image, so it stays
  put on later saves. Upload a photo for the task and the borrowed one is
  replaced. The editor says which is which under the image field.

### What a borrowed picture remembers

`imageInheritedFrom` records the task the picture came from, and
`imageInheritedKeyword` which kind it is. The kind matters because a borrowed
photo keeps the kind of the task it came from, whatever the task carrying it is
called: a fysio card showing a lege photo is holding a **lege** photo, and
lending that on as a fysio photo is exactly how one stray picture reached every
fysio card. Both marks live and die with the image they describe — a task that
gets a picture of its own loses them.

Pictures borrowed before the kind was written down are traced back through
`imageInheritedFrom` instead. An origin that can no longer be established — the
task it came from was deleted — is treated as unknown: the picture stays where it
is, but it is never lent on.

A borrowed picture of the wrong kind is let go on the task's next save, and the
slot is filled with a photo of the right kind, or left to the placeholder. Only
ever a borrowed one: a photo somebody chose is never taken away. Until that save
the card keeps showing it, and the editor says so under the image field.

The rule lives in `api/_image-rules.js` (`autoImageKeyword`, `autoImageKindOf`,
`isMismatchedBorrowedImage`, `pickAutoImage`) and is applied by `api/events.js` to
whatever any device sends. The admin page holds a copy of the same rule so a task
saved on the phone draws its borrowed picture straight away rather than a
placeholder that swaps out a second later, and so a task saved with no signal
still gets one. Keep the two in step.

## Face-aware image cropping

When you upload a task image, the admin page tries to detect faces in the browser and saves a simple focus point with the event. The dashboard then uses that focus point for daily, selected, upcoming, and admin thumbnails so faces are less likely to be cropped out.
## Email reminders

This version adds email reminders without adding a separate database.

### What is included

- The task editor has a **Use email reminders** checkbox.
- The only recipient is **Thomas** (hardcoded). Tick him, or leave it unticked
  for none. Therese was removed as a recipient: a task or a reminder setting that
  still lists her address is read without it, and any reminder already scheduled
  for her at Resend is cancelled by the next cron run (or a manual one, below) and
  scheduled again for Thomas alone.
- The selected recipients are saved onto the task in Vercel Blob.
- The server sends a task-created email through Resend when a new task is created, then schedules the task-day reminder.
- A daily `/api/reminders-cron` job refreshes the schedule so repeating/future reminders stay covered.

### Required environment variables

Add these in Vercel → Project → Settings → Environment Variables:

```txt
RESEND_API_KEY=re_your_resend_api_key
REMINDER_FROM=Home Organizer <reminders@yourdomain.com>
CRON_SECRET=make-a-long-random-secret
ORGANIZER_TIME_ZONE=Europe/Oslo
```

Keep your existing variables too:

```txt
ADMIN_PIN=your_pin_here
BLOB_READ_WRITE_TOKEN=created_by_vercel_blob
```

### About the sender address

Resend requires a verified sending identity/domain for reliable sending. Use your verified domain in `REMINDER_FROM`, for example:

```txt
REMINDER_FROM=Home Organizer <reminders@reminders.yourdomain.com>
```

For quick testing, Resend accounts often allow sending to your own verified account address, but family reminders should use a verified domain.

### How reminders work

1. You create or edit a task.
2. You tick **Use email reminders**.
3. You tick Thomas.
4. The task is saved to Vercel Blob.
5. The Vercel API sends a task-created email now.
6. It schedules another reminder for 08:00 on the task day.
7. If the task starts before 08:00, it schedules the reminder for 12:00 the day before with “Remember this task early tomorrow”.
8. The daily cron checks all tasks again and schedules upcoming repeating reminders.

The cron in `vercel.json` runs once per day:

```json
{
  "path": "/api/reminders-cron",
  "schedule": "22 3 * * *"
}
```

That works with Vercel Hobby. The exact delivery time is handled by Resend scheduled emails, not by the once-per-day Vercel cron.

### Manual cron test

After deploying, open this URL in your browser, replacing the domain and secret:

```txt
https://your-project.vercel.app/api/reminders-cron?secret=your_CRON_SECRET
```

A good response looks like JSON with `ok: true`.

## Blob efficiency changes

This version is tuned to use far fewer Vercel Blob operations:

- The dashboard no longer polls `/api/events` every 10 seconds, 10 minutes, or 2 minutes. It watches the version marker on the Blob CDN instead, which is free while nothing changes.
- Events are cached in `localStorage`, so the screen renders instantly from the last known calendar and keeps working if Blob/API is temporarily unavailable.
- On page boot the app now performs one fresh `/api/events?fresh=1` read so loading/reloading the dashboard gets the newest server data.
- After boot, fresh reads happen when the version marker moves, at midnight, and as a few-hourly safety net. Interactions are debounced and only look at the marker unless the last full read is old.
- A save of a task with no email reminders (before or after the save) skips the reminder bookkeeping, which used to cost a Blob read and a Blob write on every save. The reminder state is also no longer rewritten when a sync changed nothing.
- The display re-renders locally every minute so date/time/day changes still update without calling Blob.
- Normal `/api/events` reads still use short API/CDN caching and a small in-memory cache per serverless instance. Fresh boot/midnight reads bypass that cache on purpose.
- Uploaded images are optimized before upload, usually targeting about 650 KB instead of allowing multi-megabyte photos.
- Re-uploading the exact same image now reuses the existing Blob URL by hashing the file instead of creating duplicates.

## Picking a day on the display

Tapping the clock opens the day selector in the left card. Picking a day there shows that day's task in the big hero panel on the right, and the selector **stays up** with the picked day outlined, so the next day is one tap away. The task is deliberately not repeated in the left card. If a day holds several tasks the selector shows the count and the hero cycles through them; flipping the hero gives complete / edit / delete for whichever one is showing. Tapping the clock again returns to today and brings the weather back.

## Links in a task's note or place

A web address in a task's note or place is a link: on the front of the big
task card (over the photo), on its back, and in the task sheet the phone and
the admin list open. A tap opens it in a new tab; on the card it does not turn
the card over. `https://…`, `http://…` and `www.…` addresses count (a `www.`
one opens as `https://`). The full stop or comma after an address in a
sentence stays outside the link, and a `)` stays inside when the address opened
one. Everything else in the text is escaped as before. The code is
`linkifyText` in `index.html`.

Not linked: the rows of the admin list (each row is one button that opens the
task sheet, where the link is) and the tent slideshow, whose place line is cut
to one line and sits under a swipe.

## Paging Upcoming by swiping

When there are more upcoming tasks than fit, the ‹ › arrows by the count turn
the page. On a touch screen a **sideways swipe anywhere on the Upcoming box**
does the same: swipe left for the next tasks, right for the ones before. The
cards follow the finger and give only a little at either end; let go past
about 60 px and the page turns, with the new cards sliding in from that side,
otherwise they spring back. An up-and-down drag is left alone, the tap that
ends a swipe does not open a task, and a mouse drag does nothing (a mouse has
the arrows and the wheel, below). With reduced motion on, the page turns without the slide. The
code is `bindUpcomingSwipe` in `index.html`.

## The mouse wheel over a tile

With the pointer anywhere over a tile, the wheel scrolls what that tile has to
scroll, not only with the pointer right over the list:

- **Weather**: the hourly table holds every hour left of the day (all 24 for
  another day). The card shows as many as fit under the table's head and the
  rest scroll up under it, by wheel or finger. While there are more below, the
  last row fades out. The minute-by-minute redraw keeps the hour that was at
  the top; going home after five minutes alone scrolls back to the hour now.
- **A task's back** (the small card or the big one): the note and the email
  reminder card.
- **The to-do list.**
- **Upcoming**: the wheel turns the page, as the ‹ › arrows do: down (or
  right) for the next tasks, up (or left) for the ones before. One flick turns
  one page, a trackpad's glide included.

Over a list that can still scroll that way, the browser scrolls it as always.
The code is `bindTileWheel` in `index.html`.

## YouTube from your phone

The wall display has a hidden panel by the clock. A slim handle sits on the left
edge of the screen, level with the clock: pull it to the right and the panel
slides out, like Android's edge panel. A tap on the handle only nudges the panel
out and back to show that it wants pulling, so a stray touch on the edge opens
nothing.

Pulled out, the panel is **armed** until the next full hour: pulled out at 14:20,
it goes at 15:00. Meanwhile nothing dims or covers the dashboard, so the wall
stays bright and every card can still be tapped (a tap beside the panel no longer
closes it); its YouTube icon just smoulders with a slow, faint glow. While it is
armed the camera dimmer stays away, as it does while a video plays, and a new
deployment waits to reload. On the hour it wiggles loose and is thrown off at
random, anything from a hop to a lob just under the top of the screen, coming
down anywhere along the bottom, where it goes up in a mini nuke (see *The mini
nuke* below). Push it back left (or press Escape) to disarm it; tapping
**YouTube** or the **Settings** cog disarms it too. Pulled on to the right until it comes off, it goes up
straight away.

The pull does not have to start on the very edge. The grab area is 112px wide
and about a third of the screen tall, so the finger can start well inside the
screen: a swipe that starts right on the edge is taken by Windows (Widgets /
Task View) and never reaches the page. Past the first 30px the grab area lies
over the clock, so a tap there (no pull) is handed on to the clock, and its tap
and double tap still work right up to its edge. Only a tap on the grip itself
peeks the panel.

The panel has two buttons: **YouTube**, which shows a QR code, and under it
**Settings**, a cog that opens the calendar settings (see *Calendar settings*
below). Only the YouTube icon smoulders while the panel is armed: it is the
fuse. Scan the QR code and the phone opens a small page (this same site with
`?ytsend=<session>`) with a field for a link. Paste a YouTube link — watch,
youtu.be share, Shorts, live or playlist, with any `t=` start time kept — and
tap **Play on the wall screen**. The wall closes the QR code and plays the
video in YouTube's own player. **Another video** shows a fresh QR code while
the current video keeps playing underneath; the × closes the player.

- **How the link travels.** Through [ntfy.sh](https://ntfy.sh), a free, no-signup
  pub/sub relay — the same one the car lockscreen uses. The phone posts the link
  to a topic named after the session, and the wall holds one open stream
  (`/sse`) to that topic while the QR code is up. Nothing goes through Vercel, so
  a video costs no Blob operations and needs no admin PIN.
- **Why a stream and not polling.** ntfy limits requests per address, and at home
  the wall and the phone share one. Polling every few seconds would spend the
  allowance the phone needs to send its link. If ntfy refuses a send anyway
  (`429`), the phone says so and the button can be tapped again.
- **Who can send.** An ntfy topic is public. The session id is 64 random bits, a
  new one for every QR code, the wall only listens while that code is up, and it
  only plays YouTube links — it checks the link again itself rather than trusting
  the phone. The worst a stranger who guessed a live id could do is put a YouTube
  video on the screen.
- **Idle.** A playing video is not an idle wall: while it plays it keeps both the
  five-minute idle reset and the camera dimmer away, since nobody touches the
  screen while they watch. Paused or finished, the usual five minutes apply and
  the idle reset closes it. A QR code left up closes the same way.
- **What it loads.** The QR library (from jsDelivr) and YouTube's IFrame API are
  only fetched the first time they are needed. The IFrame API is used instead of
  a bare embed because the wall has to know whether the video is playing. Some
  owners forbid playing their videos outside YouTube; the player says so instead
  of showing a black box.

### The mini nuke

When the hour comes, an armed panel wiggles loose, its YouTube icon glowing and
spitting sparks like a lit fuse, is thrown off its dock at random and tumbles off
the bottom of the screen trailing smoke. Pulled on to the right past open, it comes off the same way at the finger's
speed. Where it leaves the screen it goes off:

- A white flash lights the whole screen and fades to a warm orange glow.
- A fireball swells at the bottom edge and rises into a mushroom cloud. The cap
  rolls over on itself like a real one (a vortex ring: puffs carried up the
  middle, out over the top and down the outside), its underside lit by the fire
  below, cooling from orange through brown to grey. The stem draws dust up from
  a flared base, and a white condensation collar flashes round it.
- A shock ring races out from the blast across the whole screen. It is what hits
  the weather card (see *The nuke's shock wave* under *Weather effects*).
- Dust rolls out along the bottom edge both ways.
- Embers and pieces of the panel fly out: frosted bits of the tray, red bits of
  the YouTube icon and its white play triangle. The biggest trail smoke.
- The dashboard shakes hard and rumbles out over about a second and a half; the
  weather's pop-out layer shakes with it so it stays on the card.

**The picture cards rattle.** Pulling the panel, and the panel working loose,
*prime* the photo cards (an armed panel only waiting for its hour lets them settle
back):
each card in the Upcoming strip becomes a small 3D object (the card is its front;
plates behind it give it a card-stock edge about 7px thick and a back like the
back of a mounted photo; a light and a shade in front of it follow its tilt), and
the cards lift a little off the strip. When the nuke's shock ring reaches a card,
it is hit away from the blast, harder the closer it went off: it is shoved and
pops towards you, the side that was hit lifts like a playing card in a gust, it
spins about the corner the ring reached first and chatters against the strip,
and springs settle it back in a second or two. A card right over the blast is
thrown up and tumbles over, showing its back, before it lands with a bounce and
rattles. The big task photo (when one is up) only rocks. The strip stops
clipping its cards while they are primed, so a thrown card can fly out over it.

Priming is what keeps this free in everyday use: until the panel is pulled or
goes off the cards are plain flat elements, with no extra elements, layers or animation
loop. A moment after the panel goes away without going off, or once the cards
have settled after a nuke, they are lowered and taken apart again. The rattle
itself only moves and fades composited layers.

It is all drawn on one canvas in the edge panel's layer, in front of the
dashboard, and takes about four seconds. The handle comes back after about three,
as the cloud clears. With reduced motion the panel just slides shut. The cloud
scales with the screen height, so it looks the same on any screen.

### A new task drops in

When a task this screen has not seen before loads into the Upcoming page on
show (saved on the phone, in another tab, ...), it is not just drawn there: it
drops in.

- The cards become the same small 3D objects the nuke rattles. The new card
  falls out of the air towards its slot from a little above it, swinging
  through flat once and turned a little, fastest just before it lands. Its
  shadow sharpens under it as it comes down.
- It lands with a thump: the nuke's shock ring, smaller and quicker, runs out
  across the strip. It starts as the card's own rounded outline and rounds off
  into a circle as it grows. A little dust puffs out from under the card and
  the dashboard jolts.
- The cards that have to make room are shoved along into their new places,
  nearest first. On a full page the last card goes over the end of the strip,
  tips over its edge and drops away (it is on the next page now).
- The ring hits every card as it reaches it, like the nuke's only softer: the
  card is pushed away from the landing, its near side lifts, it chatters, and
  springs settle it back. Then the cards are taken apart again, as after a nuke.
- More than one new card at once (a new repeating task, say) land one after
  another, 0.4 s apart.

**What counts.** Only a task whose id this screen has not seen, and only when it
lands on the page on show. Paging, the minute tick, a resize, an edited task
that moved, or a repeat coming into range redraw the strip as before. Counting
starts with the first fresh list from the server, so a reload never drops its
whole list in, and a task added while the screen was dimmed is simply there when
it wakes. Nothing moves while the page is hidden, the camera dimmer has dimmed
the screen, an overlay is up, the nuke is going off, or with reduced motion.

The ring runs on over the weather card and hits it just as the nuke's does (see
*The nuke's shock wave* under *Weather effects*): water torn off as spray, snow
scoured away, mist blown off, clouds, sun and moon knocked aside. It sets off
from the point of the landed card nearest the weather card, so the card is hit
just as the drawn ring reaches it, and a card landing right under it hits it
hardest. New tasks are rare, so the sky can afford it.

While the cards are moving the strip is not redrawn for nothing (a sync always
redraws it twice in a row, which used to throw away whatever was on it); a
change that really alters the strip puts the cards straight down first.

### Card shadows

While a card is in the air (the nuke's rattle, a card dropping in) the room
light casts its shadow on the strip. It is not a blurred square trailing the
card: the card's face, turned and tilted as it is, is projected along the light
onto the strip, so the shadow is the card's real outline there. It narrows to a
sliver as the card stands on edge, swings round and stretches as the card flips
over, slides out from under it and spreads and pales as it rises, and tucks
back in under it as it lands. While its card is down it lies under every card;
while its card is up it lies over the ones resting on the strip, so a card
thrown over its neighbour shades it. The card's own drop shadow, which sticks
to it wherever it goes, is dropped meanwhile (Sofia's pink ring stays).

It costs two blurred layers per card, which only move and fade (both done by
the compositor), built when the cards take off and removed once they settle.
The Q panel can turn it off (*Card shadows*), which the screen remembers.

### The back of a card

A card thrown over by the nuke (or turned over by the Q panel's test) shows its
back, which is a postcard: the task's time and title written by hand on the
left, a stamp, a postmark and address lines on the right. On Windows the
handwriting is Segoe Print.

It is printed facing outwards from the back, so it reads the right way round on
a card turned over sideways, and upside down on one turned over end to end, as
a real postcard would. It is lit like the front as it turns: brighter turned
towards the light, darker turned away. Like the rest of the 3D card, the back
only exists while the cards are primed.

## Sofia's tasks

A task that names Sofia gets a pink glowing ring and hearts floating up around it.
"Names Sofia" means the word *Sofia* in its title, place or note, in any case, and
also *Sofias* or *Sofia's* (so "Sofias bursdag" and "Hente sofia" count), but not
a longer word that only starts with it (*Sofiahallen*), nor *Sofie* or *Sophia*.
One added in work hours (Monday to Friday, 08:00–16:00) goes on the work
calendar too; see *Which tasks are work*.

None of it shows before **1 December 2026** (from midnight, in the screen's own
time zone); from then on it is always on. The wall redraws every minute, so it
switches on by itself within a minute of midnight, without a reload.

- **On an Upcoming card**: a pink ring with a softly pulsing glow, and eight
  hearts that float up and sway around the card's edges. The card itself clips
  what is inside it, so the hearts sit in a separate layer laid over the card's
  place in the strip and reaching a little past it. While the cards rattle after
  the mini nuke, the hearts step aside and come back once the cards settle.
- **As the big task photo** (a featured task today, or one picked from the strip):
  the ring outside, and a pink glow and hearts rising inside the photo along its
  bottom and sides.
- **On the phone's tent slides**: the glow and hearts inside the slide.
- **In the admin list**: the ring and a small heart after the title.

It is all CSS: only opacity and transform animate, so it runs on the compositor
and costs next to nothing. It pauses while the camera dimmer has dimmed the
screen, and with reduced motion the glow is steady and the hearts stand still.

### Event borders

The **Event borders** switch, in the calendar settings (*Blue Sofia frame*,
behind the cog in the pull-out panel), in the month view's footer and in the Q
panel, draws a thin ring with a soft glow, like
Sofia's pink one, around every task card on the wall: the Upcoming cards, the
big task photo and the picked-task panel. It is **blue** when the task starts
on one of Sofia's days (the blue days in the month view, hand edits included)
and **black** on the others. Sofia's own pink ring, and the work ring among
family tasks, win where they apply. It is a still ring, with nothing animated,
and it belongs to that one screen (the phone's list is left as it is). A period
moved on another screen shows within a minute, as the wall redraws.

## Sofia's weather ticker

On a morning when Sofia's clothes need some thought, a news ticker runs across
the whole width of the wall, laid over the Upcoming strip's title, just above
its cards: *DRESS SOFIA WARM! ◆ COLD down to −9°, feels like −17° in the
wind, 10° colder than yesterday. An extra wool layer under the winter suit,
thick mittens and a neck warmer ◆ SNOW from 11:00, about 4 cm: winter boots,
waterproof mittens and a spare pair in the bag ◆ …*

It is there only when all of these hold:

- **06:00 to 10:00**, by the screen's clock. The wall redraws every minute, so
  it comes and goes by itself.
- **One of Sofia's days**: the blue days of the month view, hand edits included,
  both handover days counted.
- **The screen is in family mode.** A screen in work mode (see *Work mode*)
  never shows it and does not read the forecast for it.
- **The day is not a normal one.** The weather she is out in, 07:00 to 16:00,
  has to call for something. A dry day in the usual range shows nothing at all.

What counts, most important first (the first one's headline leads the ticker):

| | When | It says |
|---|---|---|
| Very cold / Cold | the coldest hour at −15° / −8° or lower | what to wear for that cold, and how much colder than yesterday |
| Ice | freezing rain, or yesterday's wet freezing overnight (1 mm or more above 0° since yesterday morning, then a frosty morning) | grippy boots or spikes, extra time |
| Thunder / Rain | 2 hours or more of rain, or 1 mm | when, how much, rain gear and rubber boots; wool under it at 5° or less; spare clothes from 5 mm |
| Sleet | the same, at 1.5° or less | a waterproof suit over wool, waterproof mittens and a spare pair |
| Snow | 2 hours or more of snow, or 1 cm | when, how much, winter boots and waterproof mittens |
| Colder | colder than yesterday by 4° or more *and* into a colder clothing band | the clothes for today's band |
| Wind | gusts of 15 m/s or wind of 10 m/s | a windproof layer, hood and neck warmer |
| Warm | 22° or more | sun hat, sunscreen, water |
| Milder | the other way round from Colder | that lighter clothes will do |

An hour counts as wet when its weather code is rain, snow or drizzle with a
chance of 50% or more, or 0.2 mm or more is forecast. The clothing bands go by
the coldest hour she is out (air temperature, not *feels like*, which the text
gives when the wind takes off 4° or more): 15° and up, 8°, 0°, −8°, −15° and
below. The rules are `sofiaWeatherAlerts` in `index.html`; the thresholds and
the clothes are the `WX_TICKER_*` constants just above it.

- **Its own forecast.** It reads Open-Meteo for yesterday and today, hour by
  hour (the weather card's forecast starts today, and the ticker compares with
  yesterday). Only on Sofia's days, from 05:45 to 10:00, at most every half
  hour, and five minutes apart after a failed read. No key, nothing stored on
  the server.
- **A tap hides it** for the rest of that morning, on that screen.
- **Where it lies.** Centred on the *Upcoming* title, so the title (and the page
  arrows beside it) are under it until a tap; never down over the cards. It is
  under every overlay, and hidden while the phone app is out. It pauses while
  the camera dimmer has dimmed the screen. With reduced motion it stands still,
  showing the headline and the first line.
- **The look**: a glowing alert-red band, a little see-through, between two thin
  stripes, dark condensed capitals, a dark *!* box at the right end that the text comes out
  from behind, and a flash as the band snaps open. Only transforms and opacity
  move.

## Work mode

A screen can be put in **work mode**. It then shows only the tasks made in work
mode, and the family calendar can be shown alongside them with one tap. A screen
in the ordinary **family mode** shows only family tasks, so work meetings never
turn up on the family's wall or phones.

### Switching it

Work mode is hidden behind the **Q panel**, and it belongs to that one screen:
switching the desk's laptop to work does not change the wall or anybody's phone.

- **Wall**: press **Q**, or (no keyboard) **hold the date** under the clock for
  about a second. A plain tap on the date still does what it always did.
- **Phone / admin page**: **hold the clock** in the top right for about a second,
  or press **Q** on a keyboard. On the phone the Q panel is only the mode switch
  and the notes (see *Notes*).

The panel's **Mode · this screen** section has **Family** / **Work**, and below
them **Family calendar: hidden / shown**.

- **W** on a keyboard (wall or admin page) steps round the three modes without
  opening the panel: **Family → Work → Both** (work with the family calendar
  shown) → Family. Like Q, it does nothing while typing in a field or while the
  phone is up on the wall.
- The **Family / Work / Both** switch on the back of the big task card is *not*
  the screen's mode: it is which calendar that task is on (see *Which tasks are
  work*).

The choice survives reloads and the five-minute idle reset. It is saved twice,
in `localStorage` and in a `homedash_mode` cookie (`work`, `family`, with
`+family` when the family calendar is shown; 400 days, renewed on every
switch), and the cookie is read first: a `localStorage` write can fail without
a word, for one when the storage is full. A small script at the top of
`<body>` reads it before anything is drawn, so a screen in work mode starts in
work mode instead of flashing the family frame while the page loads. A browser
that wipes site data on every start (a kiosk or private window) still starts
in family mode; nothing in the page can survive that.

### What changes

- **The whole frame cools** from the warm paper colour to an indigo-grey, so the
  mode is clear at a glance. Upcoming reads *Upcoming · Work*.
- **A Work pill** sits under the date, next to the to-do chip: *Work · family
  hidden* or *Work · + family*. Tapping it shows or hides the family calendar.
- **Every view filters the same way**: the big task photo, Upcoming, the week
  dots, the day selector, the month view, the tent view on the phone and the
  admin list. It is done once, where all of them get their tasks
  (`expandEventsInRange`), so no view can miss it.
- **Work tasks are marked only among family tasks** (work mode with the family
  calendar shown): an indigo ring and a *Work* badge on the Upcoming card, a
  ring and a *Work* tag on the big photo, an indigo dot in the month view, a
  *Work* chip in the admin list. On their own they look like any task. Sofia's
  pink ring wins on a task that is both.
- **The to-do list is open by default, in the big card's place** (see below);
  × or the chip closes it for the big task photo.
- **Notes follow the mode too** (see *Notes*): family notes in family mode,
  work notes in work mode, both with the family calendar shown.
- **On the phone**: a *Work* pill by the clock, *Create a new work task*, and
  the list subtitle says which tasks are shown.

### Which tasks are work

A task has a `scope`: `family`, `work` or `both`. A task made on a screen in
work mode is a work task, any other a family task. **Both** puts it on the
family and the work calendar: it shows on a screen in family mode and on one in
work mode, with or without the family calendar shown.

- **The back of the big task card** (tap the big photo to turn it over) has
  **Family / Work / Both** in its top right corner, with the task's own calendar
  lit. One tap moves the task (the whole series, for a repeating one); it asks
  for the admin PIN if this screen has none saved. A task the screen's mode no
  longer shows leaves the big card, and the card turns back over.
- The editor shows the same **Calendar: Family / Work / Both** choice, but only
  on a device where work mode has been switched on at least once, or for a task
  that is already on the work calendar, so it never puzzles anybody else.
- Older pages and changes queued before scopes existed send no scope; the server
  then keeps the stored one, and a task without one is family.
- A task on both calendars is marked *Work* nowhere: it belongs to the family
  as much as to work. It takes its stock picture from the family's library.
- **Sofia's tasks in work hours go on both by themselves.** A task that names
  Sofia (see *Sofia's tasks*) and is added to the family calendar goes on both
  when it falls in work hours: **Monday to Friday, with some of it between
  08:00 and 16:00** Oslo time. A task with no end counts at its start, so one
  at 15:30 is in and one at 16:00 is out; one from 07:30 to 08:30 is in. A
  yearly task is left alone (it falls on another weekday every year, and is
  mostly a birthday), and only its first day counts for a task that runs past
  midnight.
  - Only when it is **added**: a task already in the calendar is never moved,
    and moving one back to *Family* afterwards sticks. A task added to the work
    calendar stays there.
  - It goes for every way in: the editor on the wall, the phone and the admin
    page (the status line says *It names Sofia and is in work hours, so it is
    on the work calendar too*), the AI link (its reply says the same) and an
    approved calendar suggestion.
  - The rule is `api/_sofia-work.js`, which decides on the server. The wall
    has a copy, `sofiaJoinsWork` in `index.html`, so the task it shows at once
    is the one the server stores; `scripts/test-ai.mjs` runs both on the same
    cases and fails if they differ. Change both together.
- The **weekly Sunday email** and the **end-of-day new tasks** email are the
  family's digests and leave work tasks out (tasks on both calendars are in).
  A work task's own email reminder, which somebody switched on for it, is still
  sent.
- **Widgets get the family only.** `/api/events` is public to read, and other
  sites show what it hands out: the car lockscreen and the Mac desktop widget.
  A plain read is the family's view, with no work tasks (tasks on both
  calendars stay), no work-only to-dos (*both* to-dos stay) and no work notes.
  HomeDash's own pages read `/api/events?scope=all` and filter by each screen's
  mode, so a widget never needs changing for this.
- Work mode is still *hidden*, not secret: anybody who adds `?scope=all` gets
  every task.
- A wall page that was open before this deploy shows work tasks as family ones
  until it reloads; it reloads by itself when it notices the new deploy.

## The AI link

One link lets an AI read the calendar and Sofia's days, and, with the write
key, add and delete events and give them pictures: a chat you paste the link into, an agent, a
Custom GPT, or Claude / ChatGPT through MCP.

```txt
https://your-project.vercel.app/api/ai?key=<AI_API_KEY>
```

### Setting it up

Add these in Vercel → Settings → Environment Variables, then redeploy:

| Variable | Does |
| --- | --- |
| `AI_API_KEY` | Reads **and writes** (adds and deletes events, sets pictures). |
| `AI_READ_KEY` | Optional. Only reads: give this one to an AI that should not change anything. |

Each must be at least 16 characters; make them random, for instance with
`openssl rand -hex 24`. Without either, the link answers that it is not set up.
`ADMIN_PIN` must be set as well, since writes go through `/api/events` with it.
A key can also be sent as `Authorization: Bearer <key>` or `X-Api-Key`
instead of in the link. Change a key in Vercel to shut out everyone who has
the old link.

### Reading

Opening the link gives plain text (Markdown) an AI takes in at once: the time
now, Sofia's days (whether today is one, the current or next period, every
period in the range), then the events day by day, each with its time, place,
note, *work*, *repeats weekly*, *done* and *Sofia* marks, and its id. Days that
are Sofia's days say so. With the write key it ends with how to add.

- **Range**: today and the next 30 days. `from=2027-01-01`, `to=2027-01-31`,
  or `days=90` (up to 400).
- **Calendar**: both, each work event marked (*work*, or *family + work* for one
  on both). `scope=family` or `scope=work`; tasks on both calendars are in either.
- **JSON**: `format=json`.

Repeating tasks are expanded into the dates they fall on, in Oslo time (a
weekly task keeps its clock time across a daylight-saving change), and a
date taken out of a repeating task is left out. Sofia's days are worked out
on the server from `DAUGHTER_SCHEDULE` in `api/_daughter-periods.js`, a copy
of the wall's (`index.html`), with the month view's changes by hand applied.
`scripts/test-ai.mjs` fails if the two copies differ: change both together.

### Adding

With `AI_API_KEY`, POST JSON to the same link:

```json
{ "title": "Tannlege", "start": "2026-12-05T14:00", "end": "2026-12-05T15:00",
  "location": "Storgata 3", "note": "", "repeat": "none", "scope": "family",
  "imageUrl": "https://example.com/photo.jpg" }
```

or, for an AI that can only open links,
`/api/ai?key=…&action=add&title=Tannlege&start=2026-12-05T14:00&image=https://…`.

- Only `title` and `start` are needed. Times without an offset are Oslo time;
  a date alone is put at 09:00 (the reply says so). `repeat` is `none`,
  `weekly`, `biweekly` or `yearly`; `scope` is `family` (default), `work` or
  `both`. A family task that names Sofia and falls in work hours goes on both
  (see *Which tasks are work*), and the reply says so.
- **The same add twice adds one task**: the same title (any case) at the same
  time on the same calendar answers *Already in the calendar* and changes
  nothing. A link opened twice, or a retried request, cannot double a task.
- **Pictures**: a public link (`image` / `imageUrl`) or the picture itself
  (`imageBase64`, plain or as a `data:` URI, POST only, about 3 MB at most
  since Vercel takes 4.5 MB per request). JPEG, PNG, WebP or GIF up to 4 MB,
  checked by its bytes, not its name. It is copied into the Blob store where
  the phone's uploads go (named by its content, so the same picture is stored
  once), so it stays when the link it came from goes. A task added without a
  picture gets a stock picture when its title names a stock word, as on the
  phone. Links to private or local addresses are refused, after redirects too.
- **A picture for a task already there**: POST
  `{"action": "picture", "id": "<id>", "imageUrl": "…"}` (or
  `action=picture&id=…&image=…` in the link). The id is the one the read gives.
- Nothing else about a task can be edited through the link; it can be deleted
  (below).

### Deleting

With `AI_API_KEY`, a task is deleted by the id the read gives:
`/api/ai?key=…&action=delete&id=<id>` in the link, POST
`{"action": "delete", "id": "<id>"}`, or an HTTP `DELETE` to
`/api/ai?key=…&id=<id>`. It goes through `/api/events` like a delete from the
phone, so the screens and the email reminders follow.

- **A repeating task needs one more word**, so an AI that meant one Monday
  cannot wipe the whole series: `date=2026-12-07` deletes only that date (as
  *delete only this occurrence* on the phone; the other dates stay), and
  `series=1` (`"series": true`) deletes every date. A bare id answers what to
  add and deletes nothing.
- A `date` that the task is not on is refused, for a single task too: a mixed-up
  id deletes nothing.
- Deleting what is already gone answers *No task has that id* (404); a date
  already taken out answers that and changes nothing. A read right after a
  delete can still show the task for up to a minute (the read cache).
- The read key cannot delete.

Before this, the link had no delete at all: an AI that added test events could
not take them out again, and every way it tried (an unknown action, an HTTP
DELETE, `/api/events` without the PIN) was refused.

A write goes through `/api/events` itself, run in the same function with the
admin PIN, so it gets every guard a save from the phone gets: the confirmed
read-modify-write, the version marker (every screen shows it within a
minute), stock pictures and email reminders. A picture that cannot be fetched
or read stops the add before anything is saved.

### MCP

The same link is an MCP server (Streamable HTTP, stateless JSON), so it can be
added as a custom connector in Claude or ChatGPT with the key in its URL. Its
tools: `get_calendar`, `get_sofia_days` and, with the write key,
`add_event`, `set_event_picture`, `delete_event` (`id`, and `date` or
`series` for a repeating event), `suggest_event` and `list_suggestions` (see
[Calendar suggestions](#calendar-suggestions)). The read key lists only the
first two.

### Costs

A read is one `/api/events` read (one simple Blob operation, often answered
from the function's one-minute cache). An add is a confirmed read and a save,
as from the phone, plus one upload when it brings a picture. The function is
`api/ai/index.js` (30 seconds, for fetching a picture); the rules are in
`api/_ai-calendar.js`.

```txt
node --test scripts/test-ai.mjs
npm install
node --experimental-test-module-mocks --test scripts/test-ai-endpoint.mjs
```

## Calendar suggestions

An AI can tell two things apart:

- **A confirmed plan** ("I'm going"): added straight to the calendar with the
  AI link's `add`, exactly as before (see [Adding](#adding)). No suggestion is
  made.
- **A tip** nobody has said yes to yet (NIO Day, a big game release): sent
  with `suggest`. It waits in a private list, **Kalenderforslag**, and is not
  in the calendar until somebody picks it and presses **Legg til valgte**.

Nothing is generated on its own: a tip is only ever there because somebody
sent it, with the AI link's write key or with the admin PIN.

### Sending a tip

A tip can come in two ways, with the same checks and into the same private
list. Neither needs a new key or PIN:

- **With the admin PIN** (`ADMIN_PIN`, the PIN the phone and every save
  already use): POST to `/api/suggestions` with the PIN in the `X-Admin-Pin`
  header. An agent that already adds events with the PIN can send tips this
  way, without the AI link's key. There is no form for it on the screens: they
  only go through the list (below).
- **With the AI link's write key** (`AI_API_KEY`, in the
  `Authorization: Bearer` header, not in a link that might be kept in a log):
  POST to `/api/ai`.

The body is the same for both:

```json
{ "action": "suggest", "title": "NIO Day", "start": "2027-01-09T19:00",
  "end": "2027-01-09T22:00", "location": "Online",
  "why": "The yearly NIO launch, streamed live.",
  "url": "https://example.com/nio-day", "imageUrl": "https://example.com/nio.jpg",
  "expires": "2027-01-09T22:00" }
```

- `title`, `start` and `why` are needed. Times without an offset are Oslo
  time; a date alone is a tip for that day, shown as *tid ikke oppgitt*.
- `url` and `imageUrl` must be public `https`/`http` links (no private or
  local addresses, no user name or password in them).
- `expires` is optional: by default a tip runs out when its event ends (or, with
  no end, at the end of its day in Oslo). A tip that has run out is hidden on
  every screen and cannot be added.
- **The same tip twice is one tip**, also after it was added or turned down:
  sending it again answers `exists` and changes nothing. *The same* is looser
  than the id (which comes from the title, in any case, and the exact start),
  because an AI asked again words and times a tip a little differently; see
  [A tip turned down stays turned down](#a-tip-turned-down-stays-turned-down).
  A tip that is already in the calendar (the same title at the same time)
  answers `in-calendar` and is not suggested.
- The reply is `201` with `"status": "suggested"` and the tip's `id`
  (`sg` and 16 hex digits); `200` with `exists` or `in-calendar` otherwise. An
  `exists` reply says `"match": "same"` (the same id) or `"match": "near"` (the
  same event, sent differently) and carries the tip it matched.
  Without the PIN, or with a wrong one, `/api/suggestions` answers `401` and
  stores nothing; the AI link answers `401` without its key and `403` for the
  read key. An AI key is not an admin PIN, nor the other way round.
- At most 100 tips can wait at once.

What became of them, with the PIN: `GET /api/suggestions?fresh=1` lists the
tips that are waiting. An added tip's event is in the calendar
(`/api/events`) under `sugg-` and the 16 hex digits of the tip's id (or under
the id of the same plan, if somebody had already added it by hand). Sending
the same tip again also answers with its `status` (`pending`, `approved`,
`dismissed` or `expired`) and, once added, its `eventId`, and stores nothing
new. With the AI link's
key: `GET /api/ai?action=suggestions&format=json` (or POST
`{"action": "suggestions"}`), optionally with
`status=pending|approved|dismissed|expired`, lists them all. The calendar read
then lists the added event under that id. Over MCP the tools are
`suggest_event` and `list_suggestions`.

### On the screens

Tips have a button of their own, apart from the notes: a small round button
with a light bulb, **beside the Upcoming heading**. The note icon under the
clock is only for notes again, as it was before tips.

- **Where.** On the wall, next to *Upcoming* (the label over the list on the
  right). On the phone (and the admin page on a computer, and the phone app
  docked on the wall), next to *Upcoming tasks*, the part the phone opens on.
  It shows on any screen with the admin PIN saved, also with no tips waiting,
  and nowhere else: a screen without the PIN shows no button and never asks for
  the list.
- **The glow.** While at least one tip is waiting (not run out), the heading and
  the button get a soft orange glow, and the wall's *Upcoming* label turns
  orange; the phone's big heading keeps its colour. No count and no dot: the
  number is in the button's name for a screen reader (*Kalenderforslag: 2
  venter*, or *ingen venter nå*). The glow fades in over half a second and
  then holds still, with no pulse; with *reduce motion*
  (`prefers-reduced-motion`) it simply appears.
  Turning the last tip down, or adding it, takes the glow away.
- **The list.** The button opens **Kalenderforslag** in a sheet of its own.
  Each tip shows its name, its day and time in Oslo time (also on a screen set
  to another time zone), the place, **Hvorfor** (the reason), **Åpne lenke**
  for its page and its picture. Soonest first.
- **Review only.** Tap tips to pick them (**Velg alle** / **Velg ingen**), then
  **Legg til valgte (n)**: only the picked ones become events, in one request.
  The rest stay, or are turned down one by one with **Avvis**. There is no form
  for new tips here; they come from the AI link or the PIN's `suggest` (above).
  The ordinary *New event* flow is unchanged.
- **Keyboard and screen readers.** The button is a real button (Enter or Space
  opens the sheet, with a visible focus ring); the sheet takes focus, Escape or
  × closes it, and focus goes back to the button. The button's tap area is at
  least 44 px, on the wall too, where it is drawn smaller.
- While the sheet is open, the wall's *Full screen* and *Camera dimmer* buttons
  step aside, so they cannot cover the sheet's buttons on a short screen (the
  opened Duo). The idle reset closes the sheet like the other panels.
- The text in this part is Norwegian; the rest of the app is not changed.

### What an added tip becomes

A family event (never work only; one that names Sofia in work hours is on
both calendars, see *Which tasks are work*) with the tip's title, time and place, its page in
the note, and its picture copied into the Blob store as for the AI link's
`add` (a picture that cannot be fetched leaves the event without one, or with a
stock picture, and the reply says so). It is not repeating, has no email
reminder, and is marked `homeOnly`, which keeps it out of the weekly and
end-of-day email digests and the TV album. No invitation, email or Google
event is made for a tip, before or after it is added.

The reason is *not* copied into the event: events are readable by every screen
(see below), and the reason stays in the private list.

### Adding twice cannot make two events

Each tip has its event id fixed in advance (`sugg-` and the tip's 16 hex
digits). Adding goes through `/api/events` with the admin PIN as one `PATCH
{"addEvents": [...]}`, which skips an id that is already there, and links a
tip to an event with the same title and time that somebody added by hand.
Only then is the tip marked as added. So:

- Two screens pressing **Legg til valgte** at once: one event each.
- The events saved but the list not (a timeout in between): the screen says so
  and tries again by itself; the retry finds the events and only marks the
  tips. Nothing is added twice.
- The events not saved: nothing changed; the retry adds them.

### Where it is kept, and who can see it

The list is one blob, `home-organizer/suggestions.sealed.json`, sealed with
AES-256-GCM like the TV's refresh token (the key is derived from
`BLOB_READ_WRITE_TOKEN`; nothing else to set up). It is not in
`events.json`, which every screen reads without a key. It is read out only by:

- `/api/suggestions` (the screens), behind the admin PIN in `X-Admin-Pin`.
  `GET` lists the waiting tips; POST `{"action": "suggest", ...}` (above),
  `{"action": "approve", "ids": [...]}` or `{"action": "dismiss", "ids":
  [...]}`. Answers are `no-store`.
- `/api/ai` with the write key (above). The read key cannot see or send tips.

The only public part is `home-organizer/suggestions-version.json`, holding a
random version and nothing else. A screen with the admin PIN reads it (a
cached CDN read, no function call) every five minutes while the page is in
view, when it comes back into view, when it is touched and when the sheet is
opened, and only fetches the list when it has changed. A screen without the
PIN shows nothing. The list is kept in memory, not in the browser's storage;
only the ids of tips just added or turned down on that screen are kept there,
for 15 minutes (see below).

If `BLOB_READ_WRITE_TOKEN` is changed, the old list can no longer be opened:
`/api/suggestions` says so, and deleting the blob starts an empty list.

Tips that were added or turned down are kept until 120 days after the
decision **and** 30 days after they ran out (by default when the event ends),
whichever is later, so the AI sending them again does not bring them back,
also for a date far ahead. Tips that ran out unanswered are dropped 30 days
after they ran out. Past 400 tips in all, the ones that ran out longest ago go
first, then the oldest decisions; a tip still waiting is never dropped for
room.

### A tip turned down stays turned down

A tip that had been turned down could come back, looking the same, as a new
waiting tip. Five ways were found and reproduced with made-up tips against a
fake store (none with the family's data); all five are closed now:

1. **The same event, sent a little differently.** The id only matches the same
   title (any case) at the very same instant. An AI asked again a week later
   writes *NIO Day 2027*, *NIO Day!*, *NIO Day – Oslo*, picks up an invisible
   character, adds seconds, gives 19:00 Oslo time as 19:00 UTC, moves it half
   an hour, or leaves the time out. Each of those made a new id, so a new,
   waiting tip. This is the likeliest cause, as an AI rarely sends the same
   text twice. Now a tip coming in is also checked against every tip still
   remembered, whatever became of it, and is *the same* when:
   - **the names match**, compared as words, ignoring case, accents,
     punctuation, dashes, quotes, emoji, invisible characters and the event's
     own year: the same words, or the same letters run together
     (*Esport-finale* / *Esportfinale*), or one inside the other with at most
     two words more (*NIO Day* / *NIO Day Oslo*; the shorter at least two
     words), or one letter off in a name of eight letters or more. Numbers
     must match exactly: *Runde 3* is not *Runde 4*;
   - **and the times match**: both with a time, starting at most two hours
     apart; one or both without a time, the same day in Oslo.

   Anything else is a different tip: the same name on another day (a weekly
   game night next week), or the same day more than two hours apart (an
   afternoon and an evening showing). When several are near, one that was
   added or turned down wins over one still waiting. The id itself is not
   changed, since it names the event an approval makes.
2. **A list cache that missed another instance's change.** Each server
   instance trusted its own copy of the list for 30 seconds. A tip turned down
   through one instance was still in the list another instance served,
   marked fresh, so the screen saw no reason to look again. Now an instance
   asks the store (a `head`, one simple operation) which copy it holds, and
   only serves its own when it is that one.
3. **A stale copy from the CDN.** For up to a minute after a change the Blob
   CDN can serve the copy from before it. The server said so (`fresh: false`)
   but the screen still showed that list, with the turned-down tip back in it.
   Now a screen remembers, for 15 minutes in its own storage, the ids it just
   added or turned down, and hides them from a list that is not fresh, or
   that was read before the decision; a fresh list read later that still has
   one shows it again (somebody else's change wins).
4. **Two writes at once.** A tip turned down on the phone while the AI's next
   tip was being stored by another instance: both built on the same copy and
   the second write undid the first, putting the tip back as waiting. Writes
   now name the copy they were built on (`ifMatch` on the Blob `put`); one
   built on a replaced copy is refused and done again on the new one. If the
   store ever refuses that condition on a copy nobody changed, the instance
   writes without it from then on (as before this change) and says so in the
   log.
5. **Forgotten too early.** A decision was forgotten 120 days after it was
   made, even when the event was still ahead, so a tip turned down in January
   for December could come back in the autumn. See the keeping rule above.

What is not known: which of these hit the family's wall. The list itself was
not looked at (it is the family's data), so this rests on the reproductions.
The tests use a fake store; how Vercel Blob answers `ifMatch` and how stale
its CDN gets were not tried against the real service.

### Files and tests

`api/_suggestions.js` (the rules, no Blob calls), `api/_suggestion-store.js`
(the sealed blob, and `enqueueSuggestion`, which both ways in use),
`api/suggestions/index.js` (the screens' endpoint) and the `suggest` /
`suggestions` actions in `api/ai/index.js`.

```txt
npm install
node --experimental-test-module-mocks --test scripts/test-suggestions.mjs
```

The tests use a fake Blob store and made-up tips: a confirmed plan going
straight in, five tips with four added in one go, adding twice, a half-done
add and its retry, two screens at once, access without and with the wrong
key or PIN, expiry, that `homeOnly` events stay out of the digests and the
TV album, and `suggest` with the PIN (stored sealed, the same tip twice,
a tip already in the calendar, a date only, the same checks as the AI link,
and refused without the PIN, with a wrong one or with an AI key).

For the five ways a turned-down tip came back: the name and time rules on
their own; a turned-down tip sent again, as it was and eight ways a little
differently (and once through the PIN), which stays turned down; distinct occurrences that stay
apart (next week, three and a half hours later, *Runde 3* and *Runde 4*, and a
drifted copy of next week's matching next week's); a second instance that
lists after another one turned a tip down; a stale CDN copy; a tip turned
down while another is added at the same moment; a store that refuses
`ifMatch`; and a decision kept until after its date.

## To-do list

Short things to get done, with no date: *Kjøpe melk*, *Send Q4 numbers*. Each
item is on the **family** list, the **work** list, or **both**. A screen in
family mode shows family and both; a screen in work mode shows work and both
(the family-calendar toggle is about the calendar, not the list).

### On the wall

- A chip under the date says how many are open (*3 to do*). Tap it and the list
  opens **in the big card's place** (where today's task photo is), always, even
  on a day with no task: the screen then keeps its two-column layout for it.
  The weather card stays the weather. Tap the chip again, or **×** in the
  list's header, to close it. Opening the list sets aside a day or task picked
  before; picking a day or task while the list is open shows that in the big
  card until the screen goes home again. In work mode the list is open by
  default. The idle reset puts the screen back to its mode's home.
- **Tap a row** to tick it off (and again to put it back). The circle pops and
  the text is struck through; the row moves to the done ones a moment later.
- **+** opens a field at the top (the touch keyboard comes up), with Family /
  Work / Both once work mode has been used on that screen. Enter or **Add** adds.
- **Hold a row** (about ¾ of a second) to edit it. The row opens in place,
  with its text in a field and the touch keyboard up, Family / Work / Both
  once work mode has been used on that screen, and **Delete**, **Cancel** and
  **Save**. Enter saves and Escape cancels. A tap beside the open row puts it
  away unsaved; on another row that is all the tap does, so nothing is ticked
  off by mistake. Emptying the text and saving does nothing: Delete is there
  for that. If the item is changed on another screen while it is open, the
  field follows as long as nothing has been typed into it; if it is deleted
  elsewhere, the open row goes away. Moving an item to a list the screen does
  not show (Work on a family screen) takes it off that screen's list.
- Ticked-off items stay on the wall, struck through, for 12 hours or until
  **Clear done**, which clears the ones that screen shows.
- Like completing a task, this needs the admin PIN saved on the wall.

### On the phone

**To-do list** under the calendar: add, tick, tap an item's text to edit it,
change its list, or delete it. The done ones fold away under *Done (n)* with
**Clear all done**.

### Where it is stored

The list rides in `events.json` as `todos`, like the daughter periods: no extra
Blob read, and the version marker carries changes to every screen. A burst of
taps is saved together: each change is queued at once (so a reload loses
nothing), and the queue sends every waiting to-do change in **one write** two and
a half seconds after the last tap, or as soon as the page is hidden. Each change
states its result (*done*, not *toggle*), so a retried write lands the same way,
and a deleted item is remembered for 30 days so a slow phone retrying its *add*
cannot bring it back. Ticked-off items are dropped from the store 30 days after
the tick. The rules live in `api/_todos.js`.

## Calendar settings

The **Settings** cog in the pull-out panel by the clock (see *YouTube from your
phone*) opens one sheet with two parts. Both belong to that one screen, like
Event borders always has.

- **Event frame** — *Blue Sofia frame* is the Event borders switch (see
  *Event borders*). The Q panel and the month view's footer show the same
  setting.
- **Birthdays** — *Show birthdays* and *All birthdays*.

The sheet closes from its ×, a tap beside it, Escape, or the five-minute idle
reset.

### Birthdays

A task is a birthday when its **name** says so, and nothing has to be added by
hand: *Bursdag mormor*, *Sofias bursdag*, *Bursdagen til Ola*, *Bursdagsfest hos
Kari*, *Ola fyller 40*, *Mormor 80-årsdag*, *Fødselsdag farfar*, *John's
birthday*, *B-day*, or a 🎂 anywhere in it. Only the title counts and only whole
words, so errands such as *Kjøpe bursdagsgave* or *Bursdagskort til Ola* are not
birthdays. The rule is `BIRTHDAY_TITLE` in `index.html`.

- **All birthdays** lists every birthday task that **repeats yearly**, soonest
  first, by month, with the weekday and how many days are left; today's is
  marked with a 🎂. A birthday task that is not set to repeat yearly is left
  out, as it is a one-off in the calendar too: set it to repeat yearly to have
  it listed. The list follows the calendar: nothing before the task's first
  date, and a year taken out of the task is skipped. The same name on the same
  date is listed once. Like every view, the list follows the screen's mode:
  work birthdays only show in work mode.
- **Show birthdays** (on until it is turned off) takes birthday tasks out of
  every view on that screen: Upcoming, the big task photo, the day selector,
  the week dots and the month view. The list still has the yearly ones. It is filtered
  in `expandEventsInRange`, where work mode filters, so no view can miss it. The
  phone's admin list always shows them, so they can still be edited.

The list is worked out from the tasks each time it is shown, so a birthday task
saved on the phone is in it within the minute. Nothing extra is stored.

## Notes

Notes are kept in the cloud and shared by every screen and phone. They are
**made only in the Q panel**, in its *Notes* section under the mode switch: on
the wall press **Q** or hold the date under the clock; on a phone hold the
clock in the top right (or press **Q**). **+ New note** opens a title and a
text box; line breaks are kept. Tap a note to change it; **Save** sends it,
**Delete** asks for a second tap (*Sure?*). Like the to-do list, writing needs
the admin PIN saved on the device.

**Family or work.** Every note is one or the other, never both, and nobody
picks it: a note saved on a screen in work mode (with or without the family
calendar shown) is a **work** note, one saved anywhere else is a **family**
note. It is settled when the note is made; editing it later, in any mode,
leaves it as it was. Notes then follow the screen's mode like tasks do: family
mode shows family notes, work mode work notes, and work mode with the family
calendar shown both, a work note marked with a small *Work* chip. That goes for
the Q panel's list, the note icon (and its count) and the notes it opens. Notes
saved before this have no scope and are family notes. The Q panel says under
the list which kind a note made there now would be.

**The note icon.** While there is at least one note, the wall shows a note icon
beside the to-do chip under the clock: the same chip, with the icon alone. With
no notes there is no icon. A tap shows every note, newest first, in full, to
read only; nothing can be written there. It closes from its ×, a tap beside it,
Escape or the idle reset. It is a quiet way in for everybody, while the Q
panel, where notes are written, stays hidden.

- **Stored** in `events.json` as `notes`, like the to-do list: no extra Blob
  read, and the version marker carries a change to every screen within the
  minute. Each save is queued on the device first, so it survives a reload and
  waits out a busy server. A deleted note is remembered for 30 days, so a slow
  phone retrying its *add* cannot bring it back. The rules live in
  `api/_notes.js` (up to 100 notes, a title of 80 characters, 4,000 characters
  of text) and are tested by `node --test scripts/test-notes.mjs`.
- **Two screens at once.** The last save wins. A note open on one screen
  follows an edit made elsewhere as long as nothing has been typed into it;
  once somebody is typing it keeps their text and says *Changed on another
  screen meanwhile*. A note deleted elsewhere while open can still be saved, as
  a new note.
- **Half written.** If the idle reset closes the Q panel in the middle of a
  note, the note is still open, as it was, the next time the panel is opened. A
  page reload loses it (the wall reloads itself after a deploy once it is idle),
  so save before walking away.
- **Not secret.** `/api/events` is public to read (the car lockscreen's widget
  reads it), and it carries the family notes like it carries the family's
  tasks and to-do list; work notes are only in `?scope=all`, like work tasks. Keep passwords and door codes out of them; the Q panel says so too.

## The phone app on the wall

The Q panel's **Open the phone app** (under the mode switch) lays a phone over
the wall, and in it runs the real phone app: the same page a phone opens with
`?admin=1`, at phone size, so it looks and works exactly as it does on a phone.
Add tasks, change or delete them, tick off to-dos, edit stock pictures. It opens
like an app: the phone rises from below, its screen shows the app icon for a
moment, then the app.

- **On a wide screen (a PC, the wall) the phone docks beside the calendar**: the
  calendar slides over to the left, drawn exactly as always but smaller, and
  the phone slides in from the right. The calendar stays live and can still be
  tapped, so a task saved on the phone can be watched dropping into Upcoming
  straight away. The **×** at the top left of the phone, where its clock would
  be, puts everything back. (While docked,
  the weather that spills out of its card and the ring a landing card sends out
  are left out: they are drawn in screen pixels, the calendar is scaled.)
- **On a narrow or upright screen** the phone is laid over the middle of the
  wall instead, and the wall behind it waits: a task added on the phone drops
  into the Upcoming strip as the phone is put away.
- **Space** on the wall (with a keyboard) puts the phone up, and presses it away
  again, without opening the Q panel. Typing in a field keeps its space.
- **Putting it away**: the **×** at the top left of the phone (where its clock
  would be), the home bar at the
  bottom of it, a tap outside it (over the middle of the wall), or Esc (Esc
  inside the app first closes whatever is open in it, such as the editor). The
  idle reset puts it away after five minutes without a touch, touches inside
  the phone included.
- **"Change date / edit"** on the wall's task cards opens the phone on that task,
  instead of leaving the wall for the admin page.
- **It shares everything with the wall**, because it is the same browser: the
  admin PIN, the queue of saves still on their way, and the screen's mode. Work
  mode switched inside the phone switches the wall, and the other way round.
- The phone is drawn at its real size (390×844 points) and only scaled down on a
  screen too short for it (docked, to at most 88% of the screen's height). Its page is unloaded when the phone is put away, so
  it does not keep syncing in the background; a save it had not finished
  sending is still in the shared queue, and the wall sends it.

## Moving a task's date from the phone

Tap a task in the phone list and its sheet has a date field and a **Change
date** button.

- **With no new date picked**, the button opens the date picker. It used to
  save the date the task already had, and nothing on the screen changed.
- **Once a new date is picked**, the button reads **Save new date** and moves
  the task.
- **A failure shows in the sheet**, in red under the date field. The page's
  status line is inside the task editor, which is hidden while the sheet is
  open, so an error used to leave the button looking dead.

## Tent view on the iPhone Duo

Fold the iPhone Duo shut and stand it up like a tent, so its outer screen is
landscape, and HomeDash turns into a full-screen slideshow of the **next 7
tasks** with their photos — the same one the car lockscreen opens. Swipe left
and right between them, or leave it and it moves on every 30 seconds. Turn the
phone upright or open it and the page underneath is back exactly as it was.

- **Which tasks.** The next seven in start order: what is on now, then what is
  coming. Finished ones drop off (a task without an end counts as one hour long),
  so do completed ones, and frequent repeats appear no further ahead than the
  wall display shows them. Each occurrence of a repeat is its own slide.
- **Photos.** Framed exactly like everywhere else in HomeDash (focus point and
  zoom from the editor). A task without a photo, or with one that is gone from
  Blob storage, gets the calm placeholder.
- **How only the outer screen gets it.** Both Duo screens are the same shape,
  about 1:1.45. Opened, the inner screen is as tall as the outer one and twice
  as wide, so held normally it is landscape too, and it can be drawn at the
  outer screen's size. It turns on only when all of these hold:
  - **this is an iPhone Duo**: the browser says iPhone, and the physical screen
    (`screen.width`/`height`) is phone-sized and between 1:1.34 and 1:1.6.
    Either Duo screen passes; other iPhones are long and thin (about 1:2.17).
    The reported screen is trusted only this far: after the phone is folded or
    opened it can go on describing the screen that was left until a reload;
  - the **window is at most 2350 real pixels wide**: the outer screen is 2034
    across in landscape, the inner one 2670, however large those pixels are
    drawn. The window and pixel ratio always describe the screen in use now;
  - the **window fits on the reported screen**: a page on the inner screen that
    is still told the outer screen's size is wider than it;
  - the **phone itself is turned on its side** (90° or 270°). A tent is the
    folded phone stood on its long edge; opened and held normally the phone is
    upright, even though its inner screen is wider than tall;
  - the window is wider than tall.
- **Rotation protection.** Turning, folding or opening the phone is a burst of
  events, and for a moment the window, the pixel ratio and the turn angle can
  disagree. Acting on such a moment could flash the slideshow onto the inner
  screen during a turn, and a change that came without an event (or with its
  event ahead of the new readings) was missed. Now:
  - the slideshow only comes up once the same readings have held for 0.7 s, and
    goes away on the first reading that says no;
  - on a Duo the readings are also taken every second, not only on resize,
    turn, pixel-ratio change and return to the page;
  - the slides are placed in percentages of their own width and re-placed by a
    `ResizeObserver`, so a size change cannot leave the next photo peeking in.
- **Rotation lock** has to be off on the phone, or the page never turns to
  landscape. Added to the home screen, HomeDash runs without Safari's bars and
  the slideshow fills the whole screen.
- **The screen stays on** while the slideshow is up (Screen Wake Lock), since the
  phone stands on the table untouched. It is let go as soon as the phone is
  turned upright.
- **Swiping.** A swipe that starts while the previous slide is still settling
  (or while the slideshow is moving on by itself) carries on from the slide that
  was arriving. It used to be able to reach only the slide already in view, so a
  quick second swipe seemed to get stuck. The car lockscreen had the same fault
  and has the same fix.
- **Checking a phone.** The config menu (hold anywhere) has a *Tent view* line
  with what the phone reports now (screen size and shape, pixel ratio, window
  size and its width in real pixels, how far the phone is turned), followed by
  the last six times the slideshow came up or went away, each with what was
  read at that moment. The list is kept per tab, so it survives a reload. If a
  screen is ever recognised wrongly, that line is what the check needs to be
  adjusted to.
- **Preview or switch off.** `?tent=1` shows it on any screen held in landscape,
  so it can be looked at on a PC; `?tent=0` keeps it off. Neither is remembered.

### Phone calendar on the outer screen, held upright

The phone calendar uses the outer screen's full width. iOS reports about 84px
of unsafe area down the outer screen's right side for its status icons, although
they only take the top corner. Padding the whole page by it left an empty strip
down one side. The phone layout's `padding` also had the left and right insets
swapped, so the strip ended up on the left. The sides are now the right way
round, and in portrait the page ignores the side insets (other iPhones report
none upright). On its side, the insets still keep the page clear of the island.

### Folding or opening with the page open

The page chooses between the wall and the phone app only once, when it loads,
based on the window size. The Duo keeps the same page open when it moves
between screens. The wall opened on the inner screen (about 890 × 626) used to
stay the wall when the phone was folded. On the outer screen held upright
(about 466 × 678), the phone-size CSS hides the wall, and the phone app had
never been set up, so the screen was empty apart from the edge handle and the
weather. On its side the tent slideshow covered the problem.

Now, when the window settles at the other kind of size, the page reloads and
shows what a fresh load on that screen would show. Folded upright you get the
phone calendar, and opened you get the wall again. The rule is the same one
that hides the wall: under 781 px wide, or a touch screen under 521 px tall.
Rotating an ordinary iPhone, or the folded Duo, never changes the kind of
size, so neither reloads. Turning the opened Duo upright does reload, because
the wall cannot be shown that narrow. The switch waits:

- until the window size has held for 1 s, so a fold cannot reload it twice;
- while something is being typed, because an on-screen keyboard can shrink
  the window on some browsers;
- in the phone app, while a task, a daughter period or a stock picture is open
  for editing. The phone app still works on the wide screen, and a reload
  would throw the edit away. It switches as soon as the editor is closed;
- on the wall, while the phone app is open on it;
- while the tent slideshow is up or about to come up. Turned upright, the
  switch follows.

Two switches are always at least 5 s apart, so a screen that keeps changing
its mind cannot keep reloading the page. A page opened with `?admin` or
`?display` stays what it was asked to be. This covers the phone app inside the
wall, which is always `?admin=1`. Each switch is a fresh page load, so it
spends one Blob read for the newest tasks, like any other load. Saves that are
still on their way stay in the phone's queue and are sent after the reload.

### Measured again once the new screen has settled

Opening the Duo could leave the dashboard almost blank: white, with only the
weather's clouds, the edge handle and the screen buttons, although the cards
were in their places. A fold is a burst of sizes, and some sizes worked out
during it stayed behind:

- **The wall's frame.** It is sized in pixels at 3:2 from the window, but only
  on windows wider than 980 px. Narrower, it kept whatever size it had been
  given last, so a reading from the other screen, or a wrong one taken in the
  middle of the change, stayed on the inner screen (about 890 px wide). The
  frame then no longer fit and the phone zoomed out. Now it is always sized
  from the window as it is now, and where the CSS decides (a phone-sized
  window, or a narrow one with a mouse that stacks the cards) the old size is
  taken away.
- **The mini nuke.** When it goes off, its canvas is measured again from the
  box it fills, so it has the screen's shape, and the mushroom, the shock
  ring's reach and its speed are worked out from that. If the screen changes
  while it is still going off, it is moved onto the new screen and stays on
  the bottom edge. After the frame had been left too large it could go off
  below the bottom of the screen.

Once the window has held the same size and pixel ratio for 0.4 s, everything
sized from it is measured again: the frame, the cards, the clock face, the
edge panel, the weather canvases, the nuke's canvas, the ticker and the phone
app on the wall. 1.5 s later it is all measured once more, for a change that
came without an event or was read before the page had laid itself out. On a
Duo the window is also read every second.

**Drawn again.** With the page's background drawn again after an opening, the
next one still left the clock face and the weather readout empty, while the
Upcoming strip, built anew, showed, and the hourly table showed only the blur
behind it. What lies in a layer of its own seems to keep the picture it had,
or none, until something in it changes. So each of those two times, and
whenever the page is shown again (unlocked, brought back, restored from the
back/forward cache), the whole page is hidden for one frame and shown again,
which has the browser draw every layer afresh, and the wall is put back at the
top. Not while text is being typed, or during a swipe or a pull of the edge
panel. A page loaded by the layout switch (opening the phone from the phone
app) is measured and drawn again 1.5 s after it loads.

**Fewer layers.** The frame no longer blurs what lies behind it: that is only
the page's smooth gradient, which looks the same blurred, and the blur made
the frame, nearly the whole screen, the largest layer of its own. And the
nuke's canvas lets go of its pixels once a nuke is over, instead of keeping a
whole window of them; it is measured again the next time.

## Weather effects

The whole dashboard lives in `index.html` — the `<style>` and `<script>` blocks inside it are what the browser runs. There is no separate bundle to edit. (Two exported copies, `script.js` and `inline.js`, used to sit next to it; nothing loaded them, and two bug fixes were accidentally applied only to those copies and never reached the app. They have been deleted — put dashboard changes in `index.html`.)

The weather card paints an ambience layer (`#weatherEffect`) behind the readout:

- Every condition gets a full-card colour wash, so rain, snow, fog, sun and thunder are recognisable from across the room. The wash is on in both layouts — previously the effects were invisible whenever a task was showing.
- Particles are generated per condition: rain streaks and ground splashes, swaying snowflakes at three depths, drifting fog banks, layered clouds, a sun with a corona and slow rays, a moon with a star field, and lightning with a full-card flash.
- Day/night comes from Open-Meteo's `is_day`. At night the card swings dark and the readout flips to light text (`.wx-dark`).
- Wind above 7.5 m/s adds gust streaks and appends the speed to the description line.
- Particles move in container-query units so they cross the card itself, and they are only rebuilt when the sky actually changes — the minute-by-minute re-render no longer restarts every animation.
- `prefers-reduced-motion` keeps the wash and static sky but drops everything that moves.

### Weather that leaves the card

Every sky now has something that leaves the weather card. Four canvases, drawn
by one animation loop (`weatherFx` in the script), sit on top of the CSS sky:

- `#weatherFx` is inside the card, over the sky but **behind the readout and the
  hourly table**: the water filling the bottom, the snow piling up and the
  falling flakes lie behind the table's frosted glass, so they never cover an
  hour. Since they no longer cover anything, they fill higher than they used
  to: up behind the table's hours to the first hour in view (never behind its
  head or above it), at most 30% of the card or 120 px. They rise exactly as
  fast as before, in pixels a second, so they take longer to fill (rain on
  the small card: about 11 minutes instead of 2½) before they run over. With
  no hourly table on the card they stop where they used to, below the lowest
  line of text.
- `#weatherSpill` lies in the dashboard frame, over the weather card but under
  every other card (clock, photo, Upcoming), and is clipped so it only ever
  paints outside the weather card. Something crossing the card edge is drawn on
  both, so it leaves without a seam, and fades out over its first 16px under a
  neighbouring card: it slides *under* the photo or the clock.
- `#weatherPop` is fixed over the whole window, in front of every card but under
  the overlays, the edge panel and the screen controls. It holds what stands
  *out* of the card over its border, the old out-of-bounds trick: drawn across
  the border, with a soft shadow on whatever lies behind it, an object seems to
  stand out of the card towards you.
- `#upcomingFx` is inside the Upcoming strip, between its background and its
  content. Water and snow that spill over the strip's top edge run down here,
  behind the title and under the photos.

What each sky does:

- **Clear, day**: the sun is a glowing ball that bulges out of the card's top
  corner, its long beams slowly turning and shining on over the clock and the
  photo. Every half minute or so a lens flare shoots out: a bright streak
  across the dashboard, a starburst on the sun, and a chain of coloured ghosts
  down the line through the card and out the other side.
- **Clear, night**: the moon (shaded, with craters) floats out of the corner,
  casting a soft shadow; every 12 to 24 seconds a shooting star streaks out of
  the card and over the next card.
- **Partly cloudy**: the sun or the moon, with a puffy cloud in front of it that
  hangs over the top edge, and a small cloud over the other corner. Flares and
  shooting stars come less often.
- **Cloudy**: clouds hang over a top corner, the top edge and the side facing a
  neighbouring card, drifting slowly, each with a shadow on whatever is behind
  it. About once a minute a small cloud breaks off and drifts away over the
  next card. Clouds are kept clear of the temperature and its icon.
- **Fog**: the card stands in a bank of mist. Many soft puffs, each lit from
  above (pale on top, cool grey underneath), ride a slow, turbulent flow, so
  the mist curls rather than slides. Cold mist sinks: it spills over the card's
  bottom edge like dry ice over a shelf, drops into the gap, pools on the
  Upcoming strip's edge and creeps along it, and about a third of it curls on
  over the front of the strip and fades. Wisps also slip out of the card's
  sides and drift over its top. The puffs are gathered in a small
  low-resolution buffer and laid over the dashboard slightly blurred, so they
  merge into one soft bank instead of showing as separate blobs. Over the
  readout itself the mist thins out, so the text stays legible. At night it is
  a pale, moonlit blue, since the frame around the card stays light.
- **Wind** (any sky): streaks blow out of the card's side, towards the
  neighbouring card.

- **Rain and drizzle** fill the bottom of the card with water: a surface seen
  from just above, rings where the drops land, the odd splash and bubble, slow
  light shafts. Full, it trembles for three seconds and then springs two or
  three leaks. Thin streams pour out of the bottom edge, where the surface dips
  over each hole, and land on the top edge of the Upcoming strip (see *The
  Upcoming strip as a ledge* below).
  On the outside, drops fall onto the card's top edge and splash, beads of
  water sit on it, and every 9 to 18 seconds (drizzle: 16 to 30) a drop runs
  down one of the card's sides in fits and starts, leaving a wet trail, and
  drips off the bottom. Water drains with the
  square root of its depth, so the streams slow down, break into drips, and
  leave beads hanging under the card that drip for about half a minute. A
  dotted tide mark shows where the water stood and dries up. Steady rain takes
  about three minutes to fill the card (heavier rain faster, drizzle about
  twice as long); the leak takes about twenty seconds.
- **Thunder** is rain, plus each lightning flash brings a branching bolt that
  strikes from above the card, over the border, down into the water, where it
  splashes. The frame around the card lights up with the flash. The card's own
  cartoon bolts are hidden while this runs.
- **Snow** piles up on the bottom of the card (lumpy, banked up at the sides,
  with the odd glinting crystal). Once full, part of it sifts out through the
  bottom edge in a powdery fall. Every few seconds a flake falls out of the
  card, and every half minute or so a gust blows a few out sideways, towards
  the photo (or towards the clock, when no task is shown) and under it. Wind
  banks the pile up on one side and blows more flakes out.
  On the outside, a cap of snow grows on the card's top edge with a shadow
  under its overhang, icicles grow from the bottom edge and drip, and large,
  soft, out-of-focus flakes fall past the card's sides as if close to the eye.
- **Fog** pours over the bottom edge as a grey haze that pools under the card.
### A few particles leak out

The card's own CSS rain drops and snowflakes are cut off at its border, but
about one in a hundred of the ones that reach it is not. The rate is worked out
from the particles actually animating in the card (each one's fall time), so it
stays at 1% whatever the sky: roughly 20 to 35 drops a minute in rain, 8 in
drizzle, 2 to 4 flakes a minute in snow. Each leaker copies the size, length,
slant, speed and sway of a randomly picked live particle and is drawn on the
spill layer, outside the card only, so it seems to pass through the border
rather than appear at it.

- Drops fall out of the bottom and splash on the Upcoming strip. The gap there
  is short, so about a third slip out of a side instead (mostly the left, as
  the rain drifts left), nudged outwards, and fall the whole way down beside
  the card. Outside, on the pale frame, they are drawn in the day colour even
  at night, or they would not show.
- Flakes drift out of the bottom onto the Upcoming strip's heap, or sway out
  over a side and slide under the next card.

### The Upcoming strip as a ledge

Water and snow that fall out of the bottom of the weather card land on the top
edge of the Upcoming strip instead of vanishing under it.

- **Water** splashes where it lands and gathers along the edge in a thin film
  that bulges over the edge and spreads sideways. Where the film gets thicker
  than about 1.6px it floods over and runs down the face of the strip as a
  sheet, behind the *Upcoming* title and on under the photos (it shows again in
  the gaps between them):
  - Each spill fans out along the edge as it goes over, and comes down the
    face as a curtain with a rounded head that swells and creeps where it meets
    dry strip. Thick water runs faster and spreads; thin water drifts towards
    the face's faint grooves (a fixed, gently wandering pattern, new on every
    visit), so a sheet gathers into streams that wander a little and merge. When
    the supply stops, the tail thins and breaks into tapering drips.
  - Everywhere water has run keeps a damp trail, which dries in from its edges
    over about ten seconds. A small spill uses itself up wetting the strip and
    stops on the way down; a big one runs off the bottom edge.
  - It is drawn the way water was on the N64: tiling textures of streaks laid
    over one another, each scrolling down at its own speed and size, so they
    slide past each other like layers of moving water. Thicker water gets more
    layers: a slow dark one and a quicker light one where it runs, a bigger,
    faster one in its deeper core, and racing froth and glints where it is a
    full sheet. Its edges catch the light on the upper left and throw a thin
    shadow on the lower right, and a bright lip shows where it rolls over the
    edge.
  - Under the hood the face is a grid of cells 4px wide and 5px tall, each
    holding how thick the water on it is; the shapes are traced through a
    softened copy of it, so the grid never shows. Drawing it takes about a
    millisecond a frame, and only while there is water on the strip.
- **Snow** (sifted powder, falling flakes) builds a small heap on the edge,
  right under the weather card where it falls; it keeps a natural slope but
  never creeps along the rest of the strip, and only the heap itself is drawn.
  Where it grows too tall, a lump slides over and tumbles down the face, under
  the photos. The heap settles slowly.
- Drips from the icicles splash on the edge.

When there is no Upcoming strip under the card, things fall on under whatever
card is there, as before.

### The nuke's shock wave

When the YouTube panel's mini nuke goes off, its shock ring sweeps over the
weather card and blows away whatever the card's sky has on it and around it. (So
does the quicker ring of a new task landing in the Upcoming strip, 1.3 screen
diagonals a second, from the edge of that card; see *A new task drops in*.) Nothing
here is physics. The ring is a circle growing at the same fixed speed the nuke
draws it (0.8 screen diagonals a second), and whatever it passes is shoved straight
away from the blast by a gust that dies away behind the ring. So where the panel
landed decides how the card is hit:

- **Which part first**: the corner nearest the blast is hit first, and the ring
  can be seen sweeping across the card from there.
- **Which way**: everything blows away from the blast. A blast right under the
  card throws things up and out over its top; one far to the side blows them
  sideways across the card and out of the other side.
- **How hard**: the push falls off with distance. Right under the card it is
  about three times as strong as from the far side of the screen, and the near
  side of the card gets more than the far side.

What each sky does when it is hit:

- **Rain, drizzle and thunder**: the water is torn off its surface as spray and a
  haze of it, and a good part of it is lost (a fifth to two thirds, more the closer
  the blast). Spray flies out over the card's border, falls back into the water,
  onto the Upcoming strip or off the screen. What is left piles up on the side away
  from the blast and sloshes back and forth, heaves up if the blast was below,
  and a swell runs off across it. The beads on the top edge, drops running down
  the sides, beads under the holes and the film on the Upcoming strip are blown
  off; streams and drips bend over in the gust. The beads grow back.
- **Snow**: the pile, the cap on the top edge and the heap on the Upcoming strip
  are scoured off in a burst of powder and spindrift that drifts down slowly and
  settles back on the pile or the strip. The icicles snap off, tumble and shatter
  on the strip. The cap grows back over about forty seconds, the icicles over
  half a minute, the pile at its usual rate.
- **Fog**: the mist is blown away from the card and thinned, no new mist comes
  for two and a half seconds, then it rolls back in all at once.
- **Clouds, sun and moon**: each is knocked away from the blast as the ring
  reaches it and springs back over a few seconds, thinning while it is out of
  place. A wisp tears off the clouds and drifts away. The sun flares.
- **Every sky**: streaks of the gust race across the card away from the blast,
  and the card's own CSS rain, snow, mist and clouds are pushed aside and thinned
  where the ring passes (rain is bent over too), then ease back.

Falling drops, flakes, mist and shooting stars caught by the gust are pushed along
with it. Spray, powder, haze and broken icicles are drawn on the pop-out layer, so
they fly out over the card's border. If the card is hidden or covered when the
nuke goes off, nothing happens to it.

### When it runs

The loop runs only while the card shows the weather, the page is in view, no
overlay (weekly weather, month view, config, YouTube) covers it and the camera
dimmer has not dimmed the screen; an overlay's blurred backdrop would otherwise
have to be re-blurred every frame. `prefers-reduced-motion` turns it off (the
card then shows its static CSS sky, sun and moon included). The snow pile and
the snow cap are drawn into strips of their own and only redrawn when they have
grown visibly; the sun, moon, clouds and fog banks are drawn once per size and
then only moved. Calm skies (sun, moon, clouds, fog) run at 30 frames a second
unless a flare, a shooting star or a gust is on.

### The Q panel (press Q)

On the wall display, press **Q** (or hold the date under the clock) to open a
small panel in the top right corner, the **Q panel**. Its first section is the
screen's **Mode** (see *Work mode*), then **Notes** (see *Notes*), then **Open
the phone app** (see *The phone app on the wall*), then the **TV screensaver**
(see *The TV screensaver* below), then **Sofia's weather ticker** (see *Sofia's
weather ticker*):

- A status line: how many pictures are in the TV album, when the album was last
  checked, or what is wrong.
- **Connect** (or *Connect again*) opens the Google sign-in in a new tab, so the
  wall stays where it is. **Update the TV now** runs the daily update straight
  away and keeps going until every picture is up.
- **Language on the TV** (*English* / *Norsk*) and **Weeks ahead on the TV**
  (1–4) are stored for the TV album, not for this screen, and the TV is updated
  at once.
- *Previews, set-up and disconnect* opens `/tv.html`.

Opening the panel reads the TV state confirmed against the store (two small
Blob reads), so the number of pictures it shows is never the one from before
the last update. After **Update the TV now** it says how many pictures were
uploaded and how many are in the album, as the update itself counted them. The
PIN is the admin PIN the screen already has; without one, the
first TV button asks for it.

**Sofia's weather ticker** says what the ticker does today and why: work mode,
not Sofia's day, a normal day, or which alerts it has and until when. **Today**,
**Cold**, **Rain** and **Snow** close the panel and run the ticker for a minute
(a tap ends it sooner), whatever the time or the day: *Today* on today's real
forecast (or *A normal day* when there is nothing to say), the others on a
made-up yesterday and today put through the same rules: a cold snap, a rainy and
windy day, and an icy morning with snow coming.

The tests follow:

- **New task drops into Upcoming at**: *First*, *Middle* or *Last* closes the
  panel and drops a made-up task ("New task (test)") into that place on the
  page on show, through the same path a real new task takes, so the cards in
  the way are shoved along and, on a full page, the last one goes over the end.
  The test task is only drawn, never saved, and cannot be opened. About three
  and a half seconds after it settles it lifts off again and the cards slide
  back.
- **Card shadows** turns the cards' shadows on the strip on or off (see *Card
  shadows* under *The mini nuke*), to compare. The choice is remembered on this
  screen.
- **Event borders** puts a thin ring around every task card, blue on Sofia's
  days and black on the others (see *Event borders*). Off until it is turned
  on; the choice is remembered on this screen.
- **Turn the cards over** closes the panel and turns every card on the strip
  over, one after another, to show its postcard back (see *The back of a card*),
  holds them face down for a couple of seconds and turns them back. Every other
  card turns over end to end and the rest sideways, so the back can be seen both
  ways round.

The weather test (sky, night, wind, fill, leak and pop-out), the mini nuke test
and the fill speed are no longer in the panel. The weather card always shows the
live weather. Q or Esc closes the panel; Q is ignored while typing in a field.

## The TV screensaver (TCL / Google TV)

HomeDash keeps a Google Photos album, **HomeDash TV**, in step with the
calendar. The TCL plays it in ambient mode, so the calendar is on the TV
whenever nobody is watching anything. No PC, no open browser: Vercel draws the
pictures and uploads them itself.

### What is in the album

In slideshow order:

1. **Today's overview**: the date, this week and next with a dot on every busy
   day, the big task (a featured task today, else today's first, else the next
   one) and the next four. It is the wall display reflowed to 16:9.
2. **A full-screen picture for every task left this week**: its photo edge to
   edge (framed with the task's own focus point and zoom), a calendar leaf with
   the day, the date and time, the place and the note.
3. **For each later week** (next week by default): an overview of that week,
   then a picture for each of its tasks.

Family tasks only, like the wall outside work mode; done tasks are left out,
and repeating tasks are cut off at the end of next month as on the wall.

Every picture is **3840 × 2160, 16:9**: the TCL's 4K panel, scaled down
cleanly on a 1080p set. It leaves out the time and the weather on purpose:
Google TV draws its own live clock and weather over ambient mode, and the
bottom-right corner of every picture is kept clear for that overlay (and for
TVs that overscan). Each overview has a small *Updated* line at the bottom left,
which shows how far behind the TV is.

### When pictures change

- A task **added, edited or moved**: its picture is drawn again. The new one
  is uploaded first, checked to be in the album, and only then is the old one
  taken out, so a failed upload leaves the last good picture up. The overviews
  that show the task are redrawn too, nothing else.
- A task **deleted, marked done, or over**: its picture leaves the album at the
  next daily update. "Over" is the task's end, or an hour after its start when
  it has no end, so a task that was on today stays up until the night.
- **A new day**: today's overview is redrawn (once a day). A task's own picture
  says "Thursday 3 December", never "tomorrow", so it is not redrawn every
  night.
- A picture **deleted by hand** in Google Photos is noticed and uploaded again.
- A task's **photo that could not be drawn** (Blob slow or briefly missing, an
  unreadable file): the slide goes up with the calm placeholder, named
  `…-nophoto.jpg`, and is drawn again on the next runs (four tries in all; the
  catch-up cron counts). The new picture is uploaded only once the photo is in
  it, so the tries add nothing to the library; while one is waiting, the
  catch-up run costs what a normal run does. **Update the TV now** always
  tries again, and so does every run once after the renderer learns a new
  kind of photo (`TV_PHOTO_DECODERS`). `/tv.html` tags such a slide *on the TV, no photo*, and its
  preview says why.
- A run that is **cut off, fails half way, or uploads a picture Google does not
  list in time** cannot leave a picture twice. Every picture's file name
  carries the start of a fingerprint of what it shows
  (`homedash-tv-week-1a2b3c4d5e.jpg`), so the next run recognises the pictures
  it put up without saving them: one that is still right is kept instead of
  being uploaded again, and any other HomeDash picture in the album is taken
  out. A failed run still swaps in what it did get up before it reports the
  error. The album settles on one picture per slide at the next run, or at once
  with **Update the TV now**.
- The album itself deleted: a new one is made on the next run; pick it again on
  the TV (`/tv.html` says so).

### Old pictures go to the retired album

**Taking a picture out of the album does not delete it.** Google's Library API
has no way to delete or trash anything, so every replaced or finished picture
stays in the account's library and counts against its storage (about 0.4–1 MB
each, JPEG). Uploads only happen when a picture changes: today's overview once
a day, and the pictures a changed task shows.

So the job gathers them in a second album, **HomeDash TV – retired**, made the
first time a picture leaves the TV:

- Every picture taken out of **HomeDash TV** is put in the retired album.
- Once, on the first full run with this version, every older HomeDash picture
  loose in the library is gathered there too. The sweep runs again after a
  move that failed, or when the retired album was deleted (deleting an album
  keeps its pictures; a new retired album is made).
- Google hands back the earlier picture for the very same bytes (a task edited
  and then changed back). Such a picture is on the TV again, so it is taken out
  of the retired album: emptying that album never takes a slide off the TV.

**To clean up:** open *HomeDash TV – retired* in Google Photos, select all, and
delete. `/tv.html` links it under *Old pictures*. Nothing in it is on the TV.
Do not pick the retired album on the TV.

No new permission is needed: the app adds its own pictures to its own album
and lists its own pictures, which the three permissions given at **Connect**
already cover.

### Keeping Vercel use down

The album is updated **once a day**, by a Vercel cron just after midnight
(`/api/tv/refresh` at 23:05 UTC, which Hobby fires some time within that hour:
00:05–01:05 in Oslo in winter, an hour later in summer). Hobby allows cron jobs
that run once a day, so nothing else is needed. A second daily cron at 01:35
UTC is a catch-up: it only does anything when the first run left pictures over
(a run stops after about 40 seconds) or never ran, and otherwise costs no Blob
operation. A change made during the day shows on the TV the next night, or at
once with **Update the TV now** in the Q panel.

What a run costs:

| The run | Blob operations | Uploads |
| --- | --- | --- |
| Nothing to do (the catch-up, most nights) | **none** | none |
| Tasks changed, or a new day (every night) | about 5 simple, 1 advanced | only the pictures that changed |
| A change no picture shows (a to-do, a task next year) | about 5 simple, 1 advanced | none |

That is about 150 simple and 30 advanced operations a month, out of Hobby's
10,000 and 2,000, and about 60 short function runs.

A run with nothing to do works like the version marker: it reads two small
files straight off the Blob CDN at their known addresses, the TV state and
`events-version.json`, both stored with a 30-day cache life. Unchanged, they
are CDN cache hits, which Blob does not bill as operations. Overwriting one
purges its CDN copy, so the next run sees the change. The addresses come from
`BLOB_READ_WRITE_TOKEN` the way `@vercel/blob` builds them; `/tv.html` says
*Daily check: Free when nothing changed* when that worked.

A failure that repeats is written once, not on every run. After three in a row
the job waits at least six hours between tries, and a revoked Google sign-in
waits for you to connect again.

All of it is one function (`api/tv/[action].js`): Hobby allows twelve per
deployment and HomeDash now uses eight (the AI link is the eighth). Drawing a picture takes 1–4 seconds; a
run stops starting new pictures after 38 seconds (the function's limit is 60),
saves what it did, and answers `"more": true`. The catch-up cron and the
**Update the TV now** button then simply call it again.

### Setting it up

1. **Google Cloud** ([console.cloud.google.com](https://console.cloud.google.com/)):
   make a project and enable the **Photos Library API**.
2. **Google Auth platform → Audience**: choose *External* and press **Publish
   app** so it says *In production*. An app left in *Testing* gets a sign-in
   that Google ends after 7 days, and the TV would stop updating. Publishing
   needs no review for your own account; Google only shows an "unverified app"
   warning when you connect.
3. **Clients → Create client → Web application**, with the redirect URI
   `https://your-project.vercel.app/api/tv/callback` (`/tv.html` shows the exact
   one for your domain).
4. **Vercel → Settings → Environment Variables**: add `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`. `CRON_SECRET` (from the email reminders) is used too:
   Vercel's cron sends it, and the TV endpoint checks it. Redeploy.
5. On the wall, press **Q** and, under *TV screensaver*, press **Connect** (or
   open **`/tv.html`** on any device and press **Connect Google Photos**). At Google's warning choose **Advanced → Go to …**
   and leave all three permissions ticked: upload, see its own album, take its
   own pictures out of that album. HomeDash makes the album and uploads the
   first pictures straight away.
6. **On the TCL**: *Settings → System → Ambient mode → Google Photos* (or the
   ambient mode settings in the Google Home app) and pick **HomeDash TV**. Only
   once.

Day to day it is run from the wall's **Q panel** (see *The Q panel* above).
`/tv.html` previews every slide exactly as it will be uploaded (nothing is
uploaded by a preview), says which are already on the TV, lists the set-up
steps with your exact redirect URI, and has **Disconnect**.

### Settings

**Language on the TV** (English or Norsk) and **Weeks ahead** (1–4, default 2:
this week and next) are picked in the wall's Q panel and stored in the TV state
(`config`). A new language redraws every picture, so expect one burst of
uploads. More weeks only adds pictures, and fewer only takes them out.

Environment variables, all optional, used until something is picked in the Q
panel:

```txt
TV_LANGUAGE=nb          # en (default, like the wall) or nb
TV_WEEKS=2              # 1-4
TV_ALBUM_TITLE=HomeDash TV
```

At most 40 pictures are kept in the album.

### What is not known yet

- **How quickly the TV notices a new picture.** The album is updated every
  night; how soon the TCL's ambient mode picks a replacement up needs
  a test on the TV.
- **Whether ambient mode keeps the album's order.** HomeDash places every
  picture in slideshow order (overview, the week's tasks, next week's
  overview …). If the TV shuffles, the order is lost; the overviews still come
  round, one per week.

### Limits

- resvg draws JPEG, PNG and GIF only. A **WebP** photo (older uploads, the
  stock library, the AI link) is turned into JPEG with `sharp` first, loaded
  only when a WebP turns up; a CMYK JPEG is turned into RGB with jpeg-js. The
  app itself now uploads every new photo as JPEG (only a small JPEG goes up
  as it is).
- A small JPEG straight from a camera keeps its EXIF rotation, which the
  renderer does not apply: such a photo can be drawn on its side. Larger
  photos are redrawn by the app on upload and are upright.
- Emoji in titles are drawn from Twemoji, fetched at drawing time. If that
  fetch fails, the title is drawn without them.
- The refresh token is stored in `home-organizer/tv/state.json`, sealed with
  AES-256-GCM under a key made from `GOOGLE_CLIENT_SECRET`. Changing that secret
  means connecting again.

### Files

- `api/_tv-render.js`: the slide plan (`buildTvPlan`) and the drawing
  (`renderTvSlide`, satori + resvg, JPEG via jpeg-js). Bump
  `TV_LAYOUT_VERSION` after changing the look, so every picture is redrawn.
- `api/_tv-job.js`: the daily sync (`runTvSync`) and the retired album.
- `api/_tv-google.js`: Google sign-in and the Photos Library calls.
- `api/_tv-state.js`: the state file, the free CDN reads, token sealing.
- `api/_tv-fonts.js`: Inter and Gelasio (a free face drawn to Georgia's
  metrics), embedded; licences in `api/_tv-fonts-LICENSE.txt`.
- `api/tv/[action].js`: the endpoints. `tv.html`: the settings page. The Q
  panel's TV section is in `index.html` (`renderTvPanel`, `bindTvPanel`).
- `scripts/test-tv.mjs`: an end-to-end test with Blob and Google faked, which
  also counts the Blob operations of each kind of run:

```txt
npm install
node --experimental-test-module-mocks scripts/test-tv.mjs
```

`package.json` says `"type": "module"`, so Vercel runs the API files as the
ES modules they are written as. Without it, Vercel converts them to CommonJS
while packing only the ES module files of `satori`, and the TV function
crashed on load with a bare 500. Every other function loads either way.

The repeat expansion is shared with the email reminders
(`expandEventOccurrences` in `api/_reminders.js`), so the TV and the emails agree
on when a repeating task falls.
