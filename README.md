# Kusum

### A clearer, more private way to follow a hospital stay

Kusum is a hospital-monitoring prototype with two web apps: one for hospital
staff and one for a patient's guardian. Staff can manage patient records, mark
bed areas on a camera view, and approve guardian access. After approval, the
guardian experience is designed to show only the assigned patient's bed view.

> **Prototype notice:** Kusum is a demo project, not a certified medical or
> security system. Use synthetic data only. Camera processing, privacy blur,
> storage, and access controls must be reviewed before any real patient data or
> camera feeds are used.

## Try Kusum

| App | Link | What it is for |
| --- | --- | --- |
| Hospital dashboard | [Open staff dashboard](https://kusum0-1.vercel.app/) | Hospital staff manage patients, bed areas, access requests, prescriptions, and occupancy. |
| Guardian app | [Open guardian app](https://kusum0-1-wsho.vercel.app/) | Guardians sign in, request access, and view the patient information shared by staff. |

The hospital dashboard needs staff sign-in. A guardian must have an account and
approved access before patient information or a live view is available.

## Demo videos

Website walkthrough videos are coming soon. Add the video links here when they
are ready.

- **Hospital dashboard:**
- live working demo 
  

https://github.com/user-attachments/assets/33daa6c7-cf02-48a8-9de5-29e211d8d818



- **Guardian app:**
- live working demo 


https://github.com/user-attachments/assets/046b0c4d-8584-4b86-94e6-4f865855d2d4



## What you can do

### For hospital staff

- Add and update patient records.
- Review guardian access requests and approve or reject them.
- Draw a rectangle around a bed in the camera image, then move or resize it
  before saving. Saved bed locations stay with the bed when patients change.
- Assign a patient to a saved bed area and enable blur for that area.
- Review prescriptions, bed occupancy, and audit history.

### For guardians

- Create an account and submit the details requested by the hospital.
- See shared patient information and prescriptions after staff approval.
- View a patient-specific camera crop when the media service is configured and
  that patient's stream is online.

## How the bed view works

A **bounding box** is a rectangle that marks a bed in the camera image. Staff
can draw one by hand or choose a suggested bed box when the optional YOLO bed
detector is running. Staff review and save the box before it is used.

After approval, the API grants a short-lived video token for that patient's
stream. The video service uses the saved rectangle to create the patient crop.
Guardians are not intended to receive the full ward view. The local demo's live
video depends on MediaMTX and FFmpeg being online; deploying the websites alone
does not start those services.

## Privacy blur and detection

The project includes a per-bed blur control and an optional server-side
nudity-blur worker. The linked GantMan NSFW model classifies a full frame; it
does not locate nudity inside a frame, so the worker blurs the full frame when
its configured threshold is reached. The worker and model must be installed and
running for automatic camera-frame blur. A browser overlay or blur setting is
not a replacement for a verified server-side privacy pipeline.

YOLO bed suggestions also require the vision worker and its bed model. Manual
bed drawing is available in the staff dashboard without YOLO.

## How the pieces connect

```mermaid
flowchart LR
  Camera[Camera or demo image] --> Media[MediaMTX video service]
  Media --> Worker[Optional vision worker<br/>YOLO beds and NSFW blur]
  Worker --> Safe[Blurred room stream and patient crops]
  Safe --> Guardian[Guardian app<br/>approved patient view]
  Staff[Hospital dashboard] --> API[Node API and SQLite]
  Guardian --> API
  API --> Media
```

The **vision worker** is a separate Python process. The **API** stores accounts,
patient records, saved bed boxes, access requests, and audit entries. **Vercel**
hosts the two frontends; the current deployment notes are in
[DEPLOYMENT.md](DEPLOYMENT.md).

## Run locally

### Requirements

- Node.js 22 or newer and npm.
- MediaMTX and FFmpeg for live video.
- Python and the packages in `services/vision/requirements.txt` if using the
  vision worker.
- The YOLO bed model is included at `services/vision/models/best.pt`. Automatic
  nudity classification also needs the GantMan model file at
  `services/vision/models/nsfw_mobilenet2.224x224.h5`; that file is not included.

### Configure the API

Create `apps/api/.env.local`. It is ignored by Git; never commit it.

```env
HOSPITAL_ADMIN_EMAIL=admin@hospital.test
HOSPITAL_ADMIN_PASSWORD=replace-with-a-strong-local-password
APP_SECRET=replace-with-a-long-random-secret
MEDIA_SECRET=devmedia
ALLOW_SYNTHETIC_DATA=true
TRIAL_STAFF_PASSWORD=replace-with-a-strong-local-trial-password
# Optional: GROQ_API_KEY=your-server-side-key
```

The API requires the admin credentials and both secrets. Synthetic trial data
is for local demos and is blocked when `NODE_ENV=production`. If you use Groq,
keep `GROQ_API_KEY` on the API server; never put it in a `VITE_` frontend
variable.

### Start the services

Start each service in its own PowerShell terminal from the repository folder.
The commands below use the demo media password `devmedia`; keep it local and
replace it with a long random secret for any hosted setup.

1. **MediaMTX:** start the local video server.

   ```powershell
   cd infra
   .\bin\mediamtx.exe .\mediamtx.yml
   ```

2. **Camera simulator:** in another terminal, publish the sample ward image as
   a looping demo stream.

   ```powershell
   cd infra
   $env:MEDIA_SECRET = 'devmedia'
   $env:SAMPLE = '..\demo-snapshots\room_1.png'
   .\simulate_camera.cmd room_1
   ```

3. **API:** install its packages once, then start the API.

   ```powershell
   cd apps/api
   npm install
   npm start
   ```

4. **Staff site:** run the dashboard and open `http://localhost:5173`.

   ```powershell
   cd apps/dashboard
   npm install
   npm run dev
   ```

5. **Guardian site:** run the guardian app and open `http://localhost:5174`.

   ```powershell
   cd apps/guardian-pwa
   npm install
   npm run dev
   ```

6. **Optional vision worker:** from the repository folder, install the Python
   packages once and place the GantMan model file at the path above.

   ```powershell
   python -m pip install -r services/vision/requirements.txt
   $env:MEDIA_SECRET = 'devmedia'
   python services/vision/worker.py --camera room_1 --model
   ```

If the vision worker or model is unavailable, automatic bed detection and
nudity classification are unavailable. Don't treat an unprocessed feed as
privacy-safe.

## Technology

- **React and Vite** power the hospital and guardian web apps.
- **Fastify and SQLite** provide the local API and demo database.
- **MediaMTX and WebRTC/WHEP** deliver live video with short-lived access tokens.
- **YOLO** suggests bed locations; staff can draw and adjust boxes manually.
- **GantMan NSFW model** provides optional frame-level explicit-content scoring.

## Deployment status and limits

The two frontend links above are deployed on Vercel. The API is intended to run
as a separate service. Live video additionally needs a reachable MediaMTX/FFmpeg
host with its WebRTC media ports configured. See [DEPLOYMENT.md](DEPLOYMENT.md)
for the current Vercel and Render setup notes.

Render's free service storage can reset, and production mode does not seed the
local synthetic trial roster. A new hosted database therefore needs its own
approved demo-data setup. Do not use real patient records or camera footage in
this prototype.
