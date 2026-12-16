import "dotenv/config";
import axios from "axios";
import { prisma } from "../utils/prisma";

const BASE_URL = "https://countriesnow.space/api/v0.1/countries";

const normalizeStateName = (name: string) => name.replace(/\s+State$/i, "").trim();

// Used when the API returns no cities for a state, so re-running the seed
// always gives the same result. The API has no LGAs for the FCT.
const FALLBACK_CITIES: Record<string, string[]> = {
  "Federal Capital Territory": ["Abaji", "Abuja Municipal", "Bwari", "Gwagwalada", "Kuje", "Kwali"],
};

const fetchStates = async () => {
  const response = await axios.post(`${BASE_URL}/states`, { country: "Nigeria" });
  return (response.data?.data?.states || []) as Array<{
    name: string;
    state_code?: string;
  }>;
};

const fetchLgas = async (stateName: string) => {
  const response = await axios.post(`${BASE_URL}/state/cities`, {
    country: "Nigeria",
    state: stateName,
  });
  return ((response.data?.data || []) as string[]).map((name) => ({ name }));
};

async function main() {
  const states = await fetchStates();
  for (const state of states) {
    const normalizedStateName = normalizeStateName(state.name);
    const stateRow = await prisma.state.upsert({
      where: { name: normalizedStateName },
      update: {
        capital: null,
        latitude: null,
        longitude: null,
      },
      create: {
        name: normalizedStateName,
        capital: null,
        latitude: null,
        longitude: null,
      },
    });

    let lgas: Array<{ name: string }> = [];
    try {
      lgas = await fetchLgas(state.name);
    } catch (error) {
      console.error(`Failed to fetch LGAs for ${state.name}`);
      lgas = [];
    }
    if (lgas.length === 0 && FALLBACK_CITIES[normalizedStateName]) {
      lgas = FALLBACK_CITIES[normalizedStateName].map((name) => ({ name }));
    }

    await prisma.city.deleteMany({ where: { stateId: stateRow.id } });
    if (lgas.length > 0) {
      await prisma.city.createMany({
        data: lgas.map((lga) => ({
          name: lga.name,
          stateId: stateRow.id,
        })),
        skipDuplicates: true,
      });
    }
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
    console.log("Seeded Nigerian states and cities.");
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
