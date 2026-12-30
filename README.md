# DragonLand

A 3D dragon flight game that installs as an app. Fly over the Shattered Isle,
gather the ember crystals, and burn the shadow beacons.

Built with [Three.js](https://threejs.org/) and [Vite](https://vite.dev/).

## Play

Open the live app: **https://possans.github.io/DragonLand/**

To install it as an app:

- **Android / Chrome / Edge:** open the link, then choose **Install app**
  (or **Install DragonLand**) in the browser menu. You can also use the
  **Install app** button on the start screen.
- **iPhone / iPad (Safari):** tap **Share**, then **Add to Home Screen**.
- **Desktop (Chrome / Edge):** click the install icon in the address bar.

After the first load, the game runs offline.

## Controls

| Keyboard | Touch | Action |
| --- | --- | --- |
| `W` / `S` | ▲ / ▼ | Climb and dive |
| `A` / `D` | ◀ / ▶ | Bank and turn |
| `Shift` | Surge | Surge forward |
| `Space` | Fire | Breathe fire |
| `Esc` / `P` | Pause button | Pause the flight |
| `M` | Mute button | Mute the sound |

Touch buttons appear on phones and tablets while you fly.

## Run locally

```bash
npm install
npm run dev       # http://127.0.0.1:5173
npm run build     # production build in dist/
npm run preview   # serve the production build
```

## Deploy

Every push to `main` builds the game and publishes it to GitHub Pages through
the workflow in `.github/workflows/deploy.yml`.
