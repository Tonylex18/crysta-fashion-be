import express from "express";
import { listCitiesByState, listCitiesByStateName, listStates } from "./locations.controller";

const locationsRoutes = express.Router();

locationsRoutes.get("/states", listStates);
locationsRoutes.get("/states/:stateId/cities", listCitiesByState);
locationsRoutes.get("/cities", listCitiesByStateName);

export default locationsRoutes;
