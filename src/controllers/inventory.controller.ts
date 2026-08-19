import { Response } from 'express';
import pool from '../config/db';
import { AuthRequest } from '../middlewares/auth.middleware';

const ensureInventoryTables = async () => {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS inventory.suppliers (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            contact_name TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            email TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS inventory.stock_movements (
            id SERIAL PRIMARY KEY,
            product_id INTEGER NOT NULL REFERENCES inventory.products(id) ON DELETE CASCADE,
            supplier_id INTEGER REFERENCES inventory.suppliers(id) ON DELETE SET NULL,
            movement_type TEXT NOT NULL CHECK (movement_type IN ('entry', 'exit', 'adjustment', 'loss')),
            quantity INTEGER NOT NULL CHECK (quantity >= 0),
            previous_stock INTEGER NOT NULL,
            new_stock INTEGER NOT NULL,
            unit_cost NUMERIC(10,2),
            reason TEXT NOT NULL DEFAULT '',
            reference TEXT NOT NULL DEFAULT '',
            created_by INTEGER REFERENCES auth.users(id) ON DELETE SET NULL,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_stock_movements_product_id
            ON inventory.stock_movements(product_id);

        CREATE INDEX IF NOT EXISTS idx_stock_movements_created_at
            ON inventory.stock_movements(created_at DESC);
    `);
};

const cleanText = (value: unknown) => String(value || '').trim();

export const getInventorySummary = async (_req: AuthRequest, res: Response) => {
    try {
        await ensureInventoryTables();

        const summaryResult = await pool.query(`
            SELECT
                COUNT(*)::int AS total_products,
                COALESCE(SUM(stock), 0)::int AS total_units,
                COALESCE(SUM(stock * price), 0)::numeric(12,2) AS inventory_value,
                COUNT(*) FILTER (WHERE stock <= COALESCE(min_stock, 0))::int AS low_stock_products,
                COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active_products
            FROM inventory.products;
        `);

        const lowStockResult = await pool.query(`
            SELECT id, name, brand, category, stock, min_stock
            FROM inventory.products
            WHERE stock <= COALESCE(min_stock, 0)
            ORDER BY stock ASC, name ASC
            LIMIT 12;
        `);

        const recentMovementsResult = await pool.query(`
            SELECT
                sm.id,
                sm.movement_type,
                sm.quantity,
                sm.previous_stock,
                sm.new_stock,
                sm.reason,
                sm.reference,
                sm.created_at,
                p.name AS product_name,
                p.brand AS product_brand,
                s.name AS supplier_name,
                u.full_name AS created_by_name
            FROM inventory.stock_movements sm
            JOIN inventory.products p ON p.id = sm.product_id
            LEFT JOIN inventory.suppliers s ON s.id = sm.supplier_id
            LEFT JOIN auth.users u ON u.id = sm.created_by
            ORDER BY sm.created_at DESC
            LIMIT 10;
        `);

        res.json({
            summary: summaryResult.rows[0],
            low_stock: lowStockResult.rows,
            recent_movements: recentMovementsResult.rows,
        });
    } catch (error) {
        console.error('ERROR OBTENIENDO RESUMEN DE INVENTARIO:', error);
        res.status(500).json({ error: 'Error al obtener resumen de inventario' });
    }
};

export const getStockMovements = async (req: AuthRequest, res: Response) => {
    const productId = req.query.product_id ? Number(req.query.product_id) : null;
    const params: Array<string | number> = [];

    let where = '';
    if (productId) {
        params.push(productId);
        where = 'WHERE sm.product_id = $1';
    }

    try {
        await ensureInventoryTables();

        const result = await pool.query(
            `
                SELECT
                    sm.id,
                    sm.product_id,
                    sm.supplier_id,
                    sm.movement_type,
                    sm.quantity,
                    sm.previous_stock,
                    sm.new_stock,
                    sm.unit_cost,
                    sm.reason,
                    sm.reference,
                    sm.created_at,
                    p.name AS product_name,
                    p.brand AS product_brand,
                    s.name AS supplier_name,
                    u.full_name AS created_by_name
                FROM inventory.stock_movements sm
                JOIN inventory.products p ON p.id = sm.product_id
                LEFT JOIN inventory.suppliers s ON s.id = sm.supplier_id
                LEFT JOIN auth.users u ON u.id = sm.created_by
                ${where}
                ORDER BY sm.created_at DESC
                LIMIT 80;
            `,
            params
        );

        res.json(result.rows);
    } catch (error) {
        console.error('ERROR OBTENIENDO MOVIMIENTOS:', error);
        res.status(500).json({ error: 'Error al obtener movimientos' });
    }
};

export const createStockMovement = async (req: AuthRequest, res: Response) => {
    const productId = Number(req.body.product_id);
    const supplierId = req.body.supplier_id ? Number(req.body.supplier_id) : null;
    const movementType = cleanText(req.body.movement_type);
    const quantity = Number(req.body.quantity);
    const unitCost = req.body.unit_cost === '' || req.body.unit_cost == null ? null : Number(req.body.unit_cost);
    const reason = cleanText(req.body.reason);
    const reference = cleanText(req.body.reference);

    const allowedTypes = ['entry', 'exit', 'adjustment', 'loss'];

    if (!productId || !allowedTypes.includes(movementType) || Number.isNaN(quantity) || quantity < 0) {
        return res.status(400).json({ error: 'Producto, tipo de movimiento y cantidad son obligatorios' });
    }

    const client = await pool.connect();

    try {
        await ensureInventoryTables();
        await client.query('BEGIN');

        const productResult = await client.query(
            'SELECT id, stock FROM inventory.products WHERE id = $1 FOR UPDATE',
            [productId]
        );

        if (productResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const previousStock = Number(productResult.rows[0].stock || 0);
        let newStock = previousStock;

        if (movementType === 'entry') newStock = previousStock + quantity;
        if (movementType === 'exit' || movementType === 'loss') newStock = previousStock - quantity;
        if (movementType === 'adjustment') newStock = quantity;

        if (newStock < 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'El movimiento dejaría el stock en negativo' });
        }

        await client.query(
            'UPDATE inventory.products SET stock = $1 WHERE id = $2',
            [newStock, productId]
        );

        const movementResult = await client.query(
            `INSERT INTO inventory.stock_movements (
                product_id, supplier_id, movement_type, quantity, previous_stock,
                new_stock, unit_cost, reason, reference, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [
                productId,
                supplierId,
                movementType,
                quantity,
                previousStock,
                newStock,
                unitCost,
                reason,
                reference,
                req.user?.id || null,
            ]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Movimiento registrado correctamente',
            movement: movementResult.rows[0],
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('ERROR CREANDO MOVIMIENTO:', error);
        res.status(500).json({ error: 'Error al registrar movimiento' });
    } finally {
        client.release();
    }
};

export const getSuppliers = async (_req: AuthRequest, res: Response) => {
    try {
        await ensureInventoryTables();

        const result = await pool.query(`
            SELECT id, name, contact_name, phone, email, notes, is_active, created_at
            FROM inventory.suppliers
            ORDER BY is_active DESC, name ASC;
        `);

        res.json(result.rows);
    } catch (error) {
        console.error('ERROR OBTENIENDO PROVEEDORES:', error);
        res.status(500).json({ error: 'Error al obtener proveedores' });
    }
};

export const createSupplier = async (req: AuthRequest, res: Response) => {
    const name = cleanText(req.body.name);
    const contactName = cleanText(req.body.contact_name);
    const phone = cleanText(req.body.phone);
    const email = cleanText(req.body.email);
    const notes = cleanText(req.body.notes);

    if (!name) {
        return res.status(400).json({ error: 'El nombre del proveedor es obligatorio' });
    }

    try {
        await ensureInventoryTables();

        const result = await pool.query(
            `INSERT INTO inventory.suppliers (name, contact_name, phone, email, notes)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [name, contactName, phone, email, notes]
        );

        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('ERROR CREANDO PROVEEDOR:', error);
        res.status(500).json({ error: 'Error al crear proveedor' });
    }
};

export const updateSupplier = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const name = cleanText(req.body.name);
    const contactName = cleanText(req.body.contact_name);
    const phone = cleanText(req.body.phone);
    const email = cleanText(req.body.email);
    const notes = cleanText(req.body.notes);
    const isActive = typeof req.body.is_active === 'boolean'
        ? req.body.is_active
        : String(req.body.is_active ?? 'true') === 'true';

    if (!name) {
        return res.status(400).json({ error: 'El nombre del proveedor es obligatorio' });
    }

    try {
        await ensureInventoryTables();

        const result = await pool.query(
            `UPDATE inventory.suppliers
             SET name = $1,
                 contact_name = $2,
                 phone = $3,
                 email = $4,
                 notes = $5,
                 is_active = $6,
                 updated_at = NOW()
             WHERE id = $7
             RETURNING *`,
            [name, contactName, phone, email, notes, isActive, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Proveedor no encontrado' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error('ERROR ACTUALIZANDO PROVEEDOR:', error);
        res.status(500).json({ error: 'Error al actualizar proveedor' });
    }
};

export const toggleSupplierStatus = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;

    try {
        await ensureInventoryTables();

        const result = await pool.query(
            `UPDATE inventory.suppliers
             SET is_active = NOT is_active,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING id, name, is_active`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Proveedor no encontrado' });
        }

        res.json({ message: 'Estado actualizado', supplier: result.rows[0] });
    } catch (error) {
        console.error('ERROR CAMBIANDO PROVEEDOR:', error);
        res.status(500).json({ error: 'Error al cambiar estado del proveedor' });
    }
};
