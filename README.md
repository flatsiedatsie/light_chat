# Light Chat

An experiment: a two-way chat between two phones using flashes of light.
Each phone blinks its camera flash to send and watches the other phone's
flash through its zoomed-in camera to receive.

Plain HTML, CSS and JavaScript. No build step, no server code.

### DEMO:
https://flatsiedatsie.github.io/light_chat/

.

Screenshot:


![Screenshot](https://github.com/flatsiedatsie/light_chat/blob/main/screenshot.png?raw=true)


## Files

- `index.html`: landing page and chat screen
- `style.css`: styles
- `app.js`: camera, flash, chat UI
- `lightcodec.js`: the encoding and the decoder (no browser APIs, so it can be tested in Node)
- `test/sim.js`: simulated flash-to-camera tests. Run `node test/sim.js`

## Running it

Browsers only allow camera access on `https://` pages (or `http://localhost`).
To use it on phones, host the folder on any static HTTPS host, for example
GitHub Pages, Netlify or Cloudflare Pages. Opening the phone's browser at
`http://<your-computer-ip>:8000` will **not** work, because that is not a secure page.

For a quick look on a computer: `python3 -m http.server 8000` in this folder,
then open http://localhost:8000.

`sw.js` is a service worker that keeps a copy of the app on the phone, so it
still opens without an internet connection once it has been loaded online. It
fetches from the network first (so new versions show up on the next reload) and
only falls back to the saved copy when the network fails or takes more than 4
seconds. The copy is named after the version stamp in `index.html`, so bump
that stamp on every change.

Sending uses the flash when the browser can switch the torch from a web page
(Chrome on Android usually can). Where it can't, such as on iPhones, the screen
becomes the light: after you tap send there is a 5-second countdown to turn the
phone around so the screen faces the other person, then the screen flashes
white and black, and a chime plays when it's done. Settings can force screen
mode on phones that do have flash control.

## The encoding

On-off keying with a fixed bit period T (100, 150, 200 (default), 300 or 500 ms).
The light is off when idle.

| Part | Units | Purpose |
|---|---|---|
| Sync | `1010 1010 1111 00` | Receiver learns the brightness levels, measures T and locks on to the long pulse |
| Count | frame(n), frame(127 - n) | Number of letters, plus its complement as a check |
| Spacer | `1111 00` | Re-sync |
| Letters | n frames | One frame per letter |
| Spacer | `1111 00` | Re-sync |
| Count | frame(n), frame(127 - n) | Number of letters again |

Each frame is 11 units, like a serial-port byte: a start pulse, 7 data bits
(ASCII, lowest bit first), an odd-parity bit, and two "off" stop units.
At 200 ms per unit that is 2.2 seconds per letter.

The receiver re-locks its timing on each frame's start pulse. A letter whose
start pulse is missing, whose parity is wrong or whose stop units aren't dark
is shown as `_`, and decoding continues with the next frame. If the first count
is lost, the receiver finds the end by looking for the closing spacer and a
count that matches the number of letters seen so far. If both counts are lost,
it estimates the length from when the light stopped.

If the receiver starts watching halfway through a message, it still locks on:
it looks for four letter frames in a row (a start pulse every 11 units, odd
parity, dark stop units, printable letters) at one of the speeds the sender can
use, and shows letters from there on. When it reads the closing count, it puts
a `_` in front for every letter it missed, so you know how much to ask for again.

The receiver works out the sender's speed from the sync pulses, so the two
phones don't need the same speed setting. Settings shows speeds in seconds per
letter (11 units): the presets are 70, 100, 150, 200, 300 and 500 ms per unit,
or 0.77 to 5.5 s per letter.

## Optimize speed (speed test)

Settings → Optimize speed sends the alphabet A–Z at 300 ms per bit for A and B,
then each letter from C on is about 9% faster, down to 30 ms per bit for Z.
The receiving phone recognises a 26-letter message that starts with "AB"
followed by a fast "C", switches to the same schedule, and shows an overlay
with the letters turning green as they arrive.

The handshake afterwards:

1. The receiver works out when the sender is surely done (the end of the
   closing count, even if it couldn't read every letter), waits one more
   second, then replies at the starting speed with the *third* letter before the last
   one in its unbroken run of correct letters. That leaves three letters
   (about 30%) of margin: the test reads each speed only once, and a whole
   message has to survive at the agreed speed.
2. The sender, which starts listening as soon as its test ends, turns that
   letter back into a speed and repeats the letter at the starting speed as
   confirmation.
3. When the receiver sees the confirmation, both phones have agreed on that
   speed. Both compute it the same way: the letter's speed rounded down to
   the nearest preset. The sender sets its Sending speed dropdown to it; the
   receiver sets its Receiving speed dropdown to it. A chosen receiving speed
   wins over nearby speeds, and the receiver also accepts a shortened sync at
   that speed, because on a slow camera the first short sync pulses can blur
   together.

Each direction is separate: a phone has a sending and a receiving speed, so
run Optimize speed on both phones. Record speeds are shown when "Show extra details" is on. After three messages
without an optimized speed, the app suggests running it.

If no reply or confirmation arrives in time, nothing changes. Both phones also
keep their best send and receive speeds in localStorage and show them in
Settings.
