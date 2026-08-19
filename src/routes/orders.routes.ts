import { Router } from 'express';
import {
  cancelMyOrder,
  createOrder,
  getMyOrders,
  getOrderById,
  getOrders,
  updateOrderDetails,
  updateOrderStatus,
} from '../controllers/orders.controller';
import { isAdmin, verifyToken } from '../middlewares/auth.middleware';

const router = Router();

router.post('/', verifyToken, createOrder);
router.get('/my', verifyToken, getMyOrders);
router.patch('/:id/cancel', verifyToken, cancelMyOrder);

router.get('/', verifyToken, isAdmin, getOrders);
router.get('/:id', verifyToken, isAdmin, getOrderById);
router.patch('/:id/details', verifyToken, isAdmin, updateOrderDetails);
router.patch('/:id/status', verifyToken, isAdmin, updateOrderStatus);

export default router;
