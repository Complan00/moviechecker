# Showwatch

Pick any cinema in the world, pick a movie, get an alarm when it's out.

- Theatres: OpenStreetMap (Nominatim + Overpass), searchable by city/address or "near me"
- Movies, genres, release dates: TMDB (free key: https://www.themoviedb.org/settings/api)

## Deploy on Render
1. Push this folder to a GitHub repo.
2. Render > New > Web Service (or Blueprint, it reads render.yaml).
3. Build: `npm install` - Start: `npm start`
4. Add environment variable `TMDB_API_KEY`.

## Run locally
    npm install
    TMDB_API_KEY=your_key npm start   # http://localhost:3000

## Notes
- "Available" = the movie's theatrical release date has arrived in the theatre's country.
  For true per-theatre showtimes, plug a showtimes provider into `/api/availability` in server.js.
- Set a contact in the `UA` string in server.js (Nominatim's usage policy asks for it).
- Alarms ring while the tab is open (it checks every minute).
