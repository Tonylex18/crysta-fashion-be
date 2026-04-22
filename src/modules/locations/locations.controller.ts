import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";

export const listStates = async (_req: Request, res: Response) => {
  try {
    const states = await prisma.state.findMany({
      orderBy: { name: "asc" },
    });
    return res.status(200).json({
      states: states.map((state: any) => ({
        id: state.id,
        name: state.name,
        capital: state.capital ?? undefined,
      })),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch states" });
  }
};

export const listCitiesByState = async (req: Request, res: Response) => {
  try {
    const { stateId } = req.params;
    const cities = await prisma.city.findMany({
      where: { stateId },
      orderBy: { name: "asc" },
    });
    return res.status(200).json({
      cities: cities.map((city: any) => ({
        id: city.id,
        name: city.name,
        state_id: city.stateId,
      })),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch cities" });
  }
};

export const listCitiesByStateName = async (req: Request, res: Response) => {
  try {
    const { state } = req.query;
    const name = String(state || "").trim();
    if (!name) {
      return res.status(400).json({ message: "state is required" });
    }
    const stateRow = await prisma.state.findFirst({
      where: { name: { equals: name, mode: "insensitive" } },
    });
    if (!stateRow) {
      return res.status(404).json({ message: "State not found" });
    }
    const cities = await prisma.city.findMany({
      where: { stateId: stateRow.id },
      orderBy: { name: "asc" },
    });
    return res.status(200).json({
      cities: cities.map((city: any) => ({
        id: city.id,
        name: city.name,
        state_id: city.stateId,
      })),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch cities" });
  }
};
