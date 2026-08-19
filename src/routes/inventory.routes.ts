import { Router } from 'express';
import {
    createStockMovement,
    createSupplier,
    getInventorySummary,
    getStockMovements,
    getSuppliers,
    toggleSupplierStatus,
    updateSupplier,
} from '../controllers/inventory.controller';
import { verifyToken, isAdmin } from '../middlewares/auth.middleware';

const router = Router();

router.use(verifyToken, isAdmin);

router.get('/summary', getInventorySummary);
router.get('/movements', getStockMovements);
router.post('/movements', createStockMovement);

router.get('/suppliers', getSuppliers);
router.post('/suppliers', createSupplier);
router.put('/suppliers/:id', updateSupplier);
router.patch('/suppliers/:id/toggle-status', toggleSupplierStatus);

export default router;
