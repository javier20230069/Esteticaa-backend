import { Router } from 'express';
import {
    createEmployee,
    getEmployeeOptions,
    getEmployees,
    toggleEmployeeStatus,
    updateEmployee,
} from '../controllers/employees.controller';
import { verifyToken, isAdmin } from '../middlewares/auth.middleware';

const router = Router();

router.use(verifyToken, isAdmin);

router.get('/', getEmployees);
router.get('/options', getEmployeeOptions);
router.post('/', createEmployee);
router.put('/:id', updateEmployee);
router.patch('/:id/toggle-status', toggleEmployeeStatus);

export default router;
