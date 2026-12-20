# Measuring smoothness from an iPhone screen recording

**Situation.** The author sends an iOS screen recording (`.mp4`) and asks how smooth the PWA is, or a jank is suspected. Read cannot open a video, but ffmpeg and ffprobe are installed (`/opt/homebrew/bin`).

**Essence.** An iOS recording has a variable frame rate. It writes a frame only when the screen changes, at up to 60 per second. A gap between frames is therefore a jank only while something on the screen is moving. Fewer frames on a still screen mean nothing.

**Solution.**

```sh
F=<video>; cd <scratch>
ffprobe -v error -show_entries stream=width,height,r_frame_rate,avg_frame_rate:format=duration -of compact "$F"
ffprobe -v error -select_streams v:0 -show_entries frame=pts_time -of csv=p=0 "$F" > pts.txt   # lines end with ","
python3 - <<'PY'
t=[float(x.strip().strip(',')) for x in open('pts.txt') if x.strip().strip(',')]
import collections; c=collections.Counter(int(x) for x in t)
print([c.get(i,0) for i in range(int(t[-1])+1)])          # frames per second
print([(round(t[i],2),round((b-a)*1000)) for i,(a,b) in enumerate(zip(t,t[1:])) if (b-a)>0.02])  # gaps, ms
PY
ffmpeg -v error -i "$F" -vf "fps=1/3,scale=196:-1,tile=7x2" -frames:v 1 -y sheet.png            # what happens when
ffmpeg -v error -ss <s> -i "$F" -t 3 -vf "fps=6,scale=150:-1,tile=10x2" -frames:v 1 -y part.png   # one moment up close
```

Read the PNGs with Read, then match each gap against them: was the screen moving at that moment? A run of 60 frames a second during motion is smooth. A gap of 50 ms or more in the middle of a scroll or an animation is a real jank.

**Measured.** On 2026-12-13, with 3000 new messages in one chat on an iPhone:
- the client took them in over about 20 seconds, with the chat list's preview counting up;
- it held 60 frames a second through all of it;
- it then opened the chat at its end with no visible gap.

The gaps in that recording were the lock screen, app switching and moments when the screen was still.

**Source.** The author's recording, sent with "impressive, look at the smoothness", 2026-12-13.
