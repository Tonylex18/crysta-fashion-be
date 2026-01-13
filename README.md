# Crysta E-commerce Backend API

A Node.js/Express backend API for the Crysta e-commerce application.

## Setup Instructions

### Prerequisites

- Node.js 18+ installed
- MongoDB running locally or MongoDB Atlas account

### Installation

1. Navigate to the backend directory:
   ```bash
   cd backend
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Create environment file:
   ```bash
   cp .env.example .env
   ```

4. Update `.env` with your configuration:
   ```env
   PORT=
   NODE_ENV=
   MONGODB_URI=
   JWT_SECRET=
   FRONTEND_URL=
   # Delivery pricing
   GOOGLE_MAPS_API_KEY=
   WAREHOUSE_ADDRESS=No. 2 Kamo Road, Behind Unique Choice Resort, Lambata, Kwali-Abuja, Abuja, FCT, Nigeria, Central Business Dis, Abuja 900103, Federal Capital Territory
   BASE_PRICE=1000
   PRICE_PER_KM=150
   ```

5. Seed the database with sample data:
   ```bash
   npm run seed
   ```

6. Start the development server:
   ```bash
   npm run dev
   ```

## Distance-based Delivery Pricing

- Endpoint: `POST /api/delivery/quote`
- Body:
  ```json
  { "customerAddress": "Lekki Phase 1, Lagos, Nigeria", "includeRaw": false }
  ```
- Response:
  ```json
  {
    "success": true,
    "origin": "No. 2 Kamo Road, Behind Unique Choice Resort, Lambata, Kwali-Abuja, Abuja, FCT, Nigeria, Central Business Dis, Abuja 900103, Federal Capital Territory",
    "destination": "Lekki Phase 1, Lagos, Nigeria",
    "distanceKm": 713.42,
    "durationText": "11 hours 30 mins",
    "fee": 107013
  }
  ```

### Google Maps setup
1. In Google Cloud Console, create/select a project.
2. Enable APIs: **Routes API** (preferred), **Distance Matrix API** (fallback), and **Places API** if you want frontend autocomplete/maps.
3. Create an API key (Credentials → Create credentials → API key).
4. Restrict the key:
   - Application restrictions: IP addresses for backend usage.
   - API restrictions: limit to the APIs above.
5. Add the key to `.env` as `GOOGLE_MAPS_API_KEY`.

### Notes
- Fee formula: `fee = BASE_PRICE + (distance_km * PRICE_PER_KM)` (rounded).
- Simple in-memory caching is applied for Distance Matrix responses (6h TTL) to reduce API calls.
- For high-traffic workloads consider Redis caching and pre-storing coordinates of popular areas.
