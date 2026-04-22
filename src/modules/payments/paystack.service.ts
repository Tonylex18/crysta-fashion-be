import axios from "axios";

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_BASE_URL = process.env.PAYSTACK_BASE_URL || "https://api.paystack.co";

if (!PAYSTACK_SECRET_KEY) {
	throw new Error("PAYSTACK_SECRET_KEY is not defined in environment variables");
}

const paystackHeaders = {
	Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
	"Content-Type": "application/json",
};

export const paystackService = {
	initializeTransaction: async (params: {
		email: string;
		amount_kobo: number;
		reference: string;
		metadata?: Record<string, any>;
	}) => {
		const response = await axios.post(
			`${PAYSTACK_BASE_URL}/transaction/initialize`,
			{
				email: params.email,
				amount: params.amount_kobo,
				reference: params.reference,
				metadata: params.metadata,
				callback_url: `${process.env.FRONTEND_URL}/checkout/success`,
			},
			{ headers: paystackHeaders }
		);

		if (!response.data?.status) {
			throw new Error(response.data?.message || "Failed to initialize payment");
		}

		return {
			authorization_url: response.data.data.authorization_url as string,
			reference: response.data.data.reference as string,
			access_code: response.data.data.access_code as string,
		};
	},
	verifyTransaction: async (reference: string) => {
		const response = await axios.get(
			`${PAYSTACK_BASE_URL}/transaction/verify/${reference}`,
			{ headers: paystackHeaders }
		);

		if (!response.data?.status) {
			throw new Error(response.data?.message || "Payment verification failed");
		}

		return response.data.data;
	},
	listRefunds: async (params?: {
		transaction?: string | number;
		currency?: string;
		page?: number;
		perPage?: number;
	}) => {
		const response = await axios.get(`${PAYSTACK_BASE_URL}/refund`, {
			headers: paystackHeaders,
			params,
		});

		if (!response.data?.status) {
			throw new Error(response.data?.message || "Failed to list refunds");
		}

		return response.data.data as Array<{
			id: number;
			transaction?: number | { id?: number; reference?: string } | null;
			status?: string;
			amount?: number;
			refunded_at?: string | null;
			createdAt?: string;
			updatedAt?: string;
		}>;
	},
	refundTransaction: async (params: { transaction: string }) => {
		const response = await axios.post(
			`${PAYSTACK_BASE_URL}/refund`,
			{
				transaction: params.transaction,
			},
			{ headers: paystackHeaders }
		);

		if (!response.data?.status) {
			throw new Error(response.data?.message || "Refund initiation failed");
		}

		return response.data.data;
	},
};
