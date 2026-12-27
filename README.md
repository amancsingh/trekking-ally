# trekking-ally
Trekking Ally : Navigate the Open Wild

To Run the backend run the following command

npx ts-node server.ts

Trekking Ally: Navigate the Open Wild

A web app for planning treks and logging trail hazards, with hazard reports saved on your device.

Features
Trail dashboard: browse and search trails such as Kothaligad, Harishchandragad and Lohagad.
Trek plan calculator: estimates duration, water, calories, rest stops and a difficulty score from the trail, season, group size and fitness level.
Hazard reporting: reports are stored in IndexedDB and queued in an outbox until you sync them.
Interactive maps: Leaflet with OpenStreetMap tiles, showing the trail location and hazard markers.
Tech Stack

React 18, TypeScript, Vite, Tailwind CSS, IndexedDB, Leaflet

Getting Started

Requires Node.js 18 or later.

bash
git clone <your-repo-url>
cd <repo-folder>
npm install
npm run dev

Demo login: user / password

How the Estimates Work

The planner uses fixed rules inspired by Naismith's Rule, not machine learning.

time (min) = (distance_km / 3.5 × 60 + elevation_m / 300 × 30) × season × fitness + group penalty

Season	Multiplier	Fitness	Multiplier
Summer	1.2	Beginner	1.5
Monsoon	1.4	Intermediate	1.0
Winter	0.95	Advanced	0.75
Autumn	1.0		

The group penalty is 5 minutes for each person beyond four.

These are rough planning estimates. Check local conditions before any trek.

Current Limitations
Server sync is simulated; there is no backend yet.
Login is a demo account, not secure authentication.
Trail data is a small static sample.
Map tiles need an internet connection.

Future Plans
Backend for shared hazard reports
Live weather data
Offline maps
Mobile app
Author

Aman Singh, B.Sc. Computer Science LinkedIn
