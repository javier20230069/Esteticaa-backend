import { Router } from 'express';
import {
  googleAuth,
  login,
  register,
  requestPasswordReset,
  resetPasswordWithCode,
} from '../controllers/auth.controller';

const router = Router();

router.post('/register', register);
router.post('/login', login);
router.post('/google', googleAuth);
router.post('/forgot-password', requestPasswordReset);
router.post('/reset-password', resetPasswordWithCode);

export default router;
