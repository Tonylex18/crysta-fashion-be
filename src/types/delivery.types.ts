export interface DeliveryInfo {
    userId: string;
    firstName: string;
    lastName: string;
    address: string;
    state?: string | null;
    cityTown: string;
    zipCode: string;
    mobile: string;
    email: string;
}
