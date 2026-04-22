import cors, { CorsOptions } from "cors";
import { Application } from "express";

const staticOrigins = new Set([
	"http://localhost:5173",
	"http://localhost:5174",
	"https://crysta-brand-admin.vercel.app",
	"https://crysta-brand-fe.vercel.app",
]);

const previewOriginPatterns = [
	/^https:\/\/crysta-brand-admin(?:-[a-z0-9-]+)?\.vercel\.app$/i,
	/^https:\/\/crysta-brand-fe(?:-[a-z0-9-]+)?\.vercel\.app$/i,
];

const corsOptions: CorsOptions = {
	credentials: true,
	origin: (origin, callback) => {
		if (!origin) {
			return callback(null, true);
		}

		if (staticOrigins.has(origin) || previewOriginPatterns.some((pattern) => pattern.test(origin))) {
			return callback(null, true);
		}

		return callback(new Error(`Origin ${origin} is not allowed by CORS`));
	},
	methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
	allowedHeaders: ["Content-Type", "Authorization"],
  };
  

const handleCors = (app: Application) => {
	app.use(cors(corsOptions));
};

export default handleCors;
