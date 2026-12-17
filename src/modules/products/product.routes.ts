import express from 'express';
import { productRoutes } from './product.controller';
import multer from '../../utils/multer/multer';
import { authenticate } from '../../shared/middleware/authenticate';
import { optionalAuthenticate } from '../../shared/middleware/optional-authenticate';
import { authorizeRoles } from '../../shared/middleware/auth-user-roles.middleware';
import { Role } from '../../shared/enums/user-role.enum';
import { requireReauth } from "../../shared/middleware/require-reauth";
import { getFlashSalePicks, getProductsByIds, getRecommended, getSuggestions } from './product-carousels.controller';


const ProductRoutes = express.Router();


ProductRoutes.get('/get-stats', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.getProductStats);
ProductRoutes.get('/get-featured', productRoutes.getFeaturedProducts);
ProductRoutes.get('/get-top-rated', productRoutes.getTopRatedProducts);
ProductRoutes.get('/low-stock', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.getLowStockProducts);
ProductRoutes.get('/out-of-stock', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.getOutOfStockProducts);
ProductRoutes.get('/search-products', productRoutes.searchProducts);
ProductRoutes.get('/by-ids', getProductsByIds);
ProductRoutes.get('/flash-sale-picks', getFlashSalePicks);
ProductRoutes.post('/suggestions', getSuggestions);
ProductRoutes.post('/recommended', getRecommended);
ProductRoutes.get('/category/:categoryId', productRoutes.getProductsByCategory);
ProductRoutes.patch('/bulk/update', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.bulkUpdateProducts);
ProductRoutes.delete('/bulk/delete', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, productRoutes.bulkDeleteProducts);
ProductRoutes.post('/add-product', authenticate, authorizeRoles([Role.ADMIN]),  multer.uploadFiles.fields([ { name: 'image_url', maxCount: 1 },
    { name: 'images', maxCount: 10 }, ]),
   productRoutes.addProduct);
ProductRoutes.get('/get-products', optionalAuthenticate, productRoutes.getAllProducts);
ProductRoutes.get('/get-single-product/:id', optionalAuthenticate, productRoutes.getProductById);
ProductRoutes.put('/update-product/:id', authenticate, authorizeRoles([Role.ADMIN]),  multer.uploadFiles.fields([ { name: 'image_url', maxCount: 1 },
    { name: 'images', maxCount: 10 }, ]), productRoutes.updateProduct);
ProductRoutes.patch('/update-stock/:id/stock', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.updateStock);
ProductRoutes.patch('/activate-product/:id', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.activateProduct);
ProductRoutes.patch('/deactivate-product/:id', authenticate, authorizeRoles([Role.ADMIN]), productRoutes.deactivateProduct);
ProductRoutes.delete('/delete-product/:id', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, productRoutes.deleteProduct);

export default ProductRoutes;
