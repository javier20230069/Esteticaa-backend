import { Response } from 'express';
import { Pool, PoolClient } from 'pg';
import pool from '../config/db';
import { AuthRequest } from '../middlewares/auth.middleware';
import { sendMail } from '../utils/mailer';

type OrderStatus = 'pending' | 'confirmed' | 'completed' | 'canceled';
type PaymentStatus = 'pending' | 'partial' | 'paid' | 'refunded' | 'canceled';
type DeliveryMethod = 'pickup' | 'delivery';

interface IncomingOrderItem {
  id?: number | string;
  product_id?: number | string;
  quantity?: number | string;
}

interface ProductRow {
  id: number;
  name: string;
  brand: string | null;
  category: string | null;
  size: string | null;
  price: string | number;
  stock: number;
  image_url: string | null;
}

interface PreparedOrderItem {
  product: ProductRow;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface OrderRow {
  id: number;
  client_id: number;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_method: string | null;
  payment_reference: string | null;
  paid_amount: string | number;
  paid_at: string | Date | null;
  delivery_method: DeliveryMethod;
  delivery_address: string | null;
  customer_notes: string | null;
  admin_notes: string | null;
  subtotal_amount: string | number;
  total_amount: string | number;
  created_at: string | Date;
  updated_at: string | Date;
  client_name?: string | null;
  client_email?: string | null;
  client_phone?: string | null;
  item_count?: number;
  product_units?: number;
}

interface OrderHistoryRow {
  id: number;
  order_id: number;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  note: string | null;
  created_by: number | null;
  created_by_name?: string | null;
  created_at: string | Date;
}

interface OrderItemRow {
  id: number;
  order_id: number;
  product_id: number | null;
  product_name: string;
  product_brand: string | null;
  product_category: string | null;
  product_size: string | null;
  unit_price: string | number;
  quantity: number;
  line_total: string | number;
  image_url: string | null;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const validStatuses: OrderStatus[] = ['pending', 'confirmed', 'completed', 'canceled'];
const validPaymentStatuses: PaymentStatus[] = ['pending', 'partial', 'paid', 'refunded', 'canceled'];
const validDeliveryMethods: DeliveryMethod[] = ['pickup', 'delivery'];

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

const formatMoney = (value: unknown) =>
  new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
  }).format(Number(value || 0));

const formatDateTime = (value: string | Date) =>
  new Intl.DateTimeFormat('es-MX', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'America/Mexico_City',
  }).format(new Date(value));

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

type CompleteOrder = OrderRow & {
  items?: OrderItemRow[];
  history?: OrderHistoryRow[];
};

const getSiteSettingValue = async (key: string, fallback: string) => {
  try {
    const result = await pool.query(
      'SELECT setting_value FROM public.site_settings WHERE setting_key = $1 LIMIT 1',
      [key]
    );

    return result.rows[0]?.setting_value || fallback;
  } catch (error) {
    return fallback;
  }
};

const sendOrderConfirmationEmail = async (order: CompleteOrder | null) => {
  if (!order?.client_email) return;

  const businessAddress = await getSiteSettingValue(
    'business_address',
    'Velazquez Ibarra 22, Centro, Huejutla, Hgo. C.P. 43011'
  );
  const phonePrimary = await getSiteSettingValue('phone_primary', '771 202 8110');
  const items = order.items || [];
  const safeClientName = escapeHtml(order.client_name || 'cliente');
  const safeBusinessAddress = escapeHtml(businessAddress);
  const safePhonePrimary = escapeHtml(phonePrimary);
  const deliveryLabel = order.delivery_method === 'delivery' ? 'Envio a domicilio' : 'Recoger en local';

  const itemsText = items
    .map((item) => `- ${item.product_name} x${item.quantity}: ${formatMoney(item.line_total)}`)
    .join('\n');

  const itemsHtml = items
    .map(
      (item) => `
        <tr>
          <td style="padding:10px;border-bottom:1px solid #eadbc6">
            <strong>${escapeHtml(item.product_name)}</strong>
            <br />
            <span style="color:#8b7866;font-size:12px">${escapeHtml(item.product_brand || item.product_category || 'Producto')}</span>
          </td>
          <td style="padding:10px;border-bottom:1px solid #eadbc6;text-align:center">${item.quantity}</td>
          <td style="padding:10px;border-bottom:1px solid #eadbc6;text-align:right">${formatMoney(item.line_total)}</td>
        </tr>
      `
    )
    .join('');

  await sendMail({
    to: order.client_email,
    subject: `Tu pedido #${order.id} fue registrado`,
    text:
      `Hola ${order.client_name || 'cliente'}, tu pedido fue registrado correctamente.\n\n` +
      `Pedido: #${order.id}\n` +
      `Fecha: ${formatDateTime(order.created_at)}\n` +
      `Entrega: ${deliveryLabel}\n` +
      `Estado: Pendiente\n` +
      `Pago: Pendiente\n\n` +
      `Productos:\n${itemsText}\n\n` +
      `Total: ${formatMoney(order.total_amount)}\n` +
      `Direccion del negocio: ${businessAddress}\n` +
      `Telefono: ${phonePrimary}\n\n` +
      'Te avisaremos cuando tu pedido cambie de estado.',
    html: `
      <div style="font-family:Arial,sans-serif;background:#faf6f0;padding:24px;color:#2e1a0e">
        <div style="max-width:620px;margin:auto;background:#fff;border:1px solid #eadbc6;border-radius:18px;overflow:hidden">
          <div style="background:#2b160c;color:#fff;padding:24px">
            <p style="margin:0 0 8px;color:#d5a94f;letter-spacing:3px;font-size:12px;font-weight:700">PEDIDO REGISTRADO</p>
            <h1 style="margin:0;font-size:26px">Ezequiel Castillo Hair Designer</h1>
          </div>
          <div style="padding:26px">
            <p style="font-size:17px;margin:0 0 18px">Hola <strong>${safeClientName}</strong>, recibimos tu pedido correctamente.</p>
            <div style="background:#fff8ee;border:1px solid #eadbc6;border-radius:14px;padding:18px;margin-bottom:18px">
              <p style="margin:0 0 10px"><strong>Pedido:</strong> #${order.id}</p>
              <p style="margin:0 0 10px"><strong>Fecha:</strong> ${formatDateTime(order.created_at)}</p>
              <p style="margin:0 0 10px"><strong>Entrega:</strong> ${deliveryLabel}</p>
              <p style="margin:0"><strong>Estado:</strong> Pendiente de confirmacion</p>
            </div>
            <table style="width:100%;border-collapse:collapse;margin-bottom:18px">
              <thead>
                <tr>
                  <th style="text-align:left;padding:10px;border-bottom:1px solid #d7b98f;color:#7a4a21">Producto</th>
                  <th style="text-align:center;padding:10px;border-bottom:1px solid #d7b98f;color:#7a4a21">Cant.</th>
                  <th style="text-align:right;padding:10px;border-bottom:1px solid #d7b98f;color:#7a4a21">Importe</th>
                </tr>
              </thead>
              <tbody>${itemsHtml}</tbody>
            </table>
            <div style="text-align:right;background:#f7efe4;border-radius:14px;padding:16px;margin-bottom:18px">
              <span style="display:block;color:#7a6657;font-size:13px">Total del pedido</span>
              <strong style="font-size:24px">${formatMoney(order.total_amount)}</strong>
            </div>
            <p style="margin:0 0 8px"><strong>Direccion:</strong> ${safeBusinessAddress}</p>
            <p style="margin:0 0 18px"><strong>Telefono:</strong> ${safePhonePrimary}</p>
            <p style="margin:0;color:#7a6657;font-size:14px">Te avisaremos cuando tu pedido cambie de estado.</p>
          </div>
        </div>
      </div>
    `,
  });
};

const normalizeOptionalText = (value: unknown) => {
  if (value === undefined) return undefined;
  const text = String(value || '').trim();
  return text.length > 0 ? text : null;
};

const parseMoney = (value: unknown) => {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount < 0) {
    throw new HttpError(400, 'El monto pagado debe ser un numero valido mayor o igual a cero.');
  }

  return roundMoney(amount);
};

const parseOptionalDate = (value: unknown) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;

  const date = new Date(String(value));

  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, 'La fecha de pago no es valida.');
  }

  return date;
};

const ensureOrdersTables = async (db: Pool | PoolClient = pool) => {
  await db.query(`
    CREATE SCHEMA IF NOT EXISTS operations;

    CREATE TABLE IF NOT EXISTS operations.orders (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      payment_status TEXT NOT NULL DEFAULT 'pending',
      payment_method TEXT,
      payment_reference TEXT,
      paid_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      paid_at TIMESTAMP,
      delivery_method TEXT NOT NULL DEFAULT 'pickup',
      delivery_address TEXT,
      customer_notes TEXT,
      admin_notes TEXT,
      subtotal_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      total_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE operations.orders
      ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES auth.users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS payment_method TEXT,
      ADD COLUMN IF NOT EXISTS payment_reference TEXT,
      ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS delivery_method TEXT NOT NULL DEFAULT 'pickup',
      ADD COLUMN IF NOT EXISTS delivery_address TEXT,
      ADD COLUMN IF NOT EXISTS customer_notes TEXT,
      ADD COLUMN IF NOT EXISTS admin_notes TEXT,
      ADD COLUMN IF NOT EXISTS subtotal_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS total_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS operations.order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES operations.orders(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES inventory.products(id) ON DELETE SET NULL,
      product_name TEXT NOT NULL,
      product_brand TEXT,
      product_category TEXT,
      product_size TEXT,
      unit_price NUMERIC(10,2) NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      line_total NUMERIC(10,2) NOT NULL DEFAULT 0,
      image_url TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS operations.order_status_history (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES operations.orders(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      note TEXT,
      created_by INTEGER REFERENCES auth.users(id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_orders_client_id ON operations.orders(client_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON operations.orders(status);
    CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON operations.order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_status_history_order_id ON operations.order_status_history(order_id);
  `);
};

const normalizeItems = (items: IncomingOrderItem[]) => {
  const grouped = new Map<number, number>();

  items.forEach((item) => {
    const productId = Number(item.product_id ?? item.id);
    const quantity = Math.floor(Number(item.quantity ?? 1));

    if (!Number.isInteger(productId) || productId <= 0) {
      throw new HttpError(400, 'Uno de los productos del carrito no es valido.');
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new HttpError(400, 'La cantidad de cada producto debe ser mayor a cero.');
    }

    grouped.set(productId, (grouped.get(productId) || 0) + quantity);
  });

  return Array.from(grouped.entries()).map(([productId, quantity]) => ({
    productId,
    quantity,
  }));
};

const attachItemsToOrders = async (orders: OrderRow[], db: Pool | PoolClient = pool) => {
  if (orders.length === 0) return [];

  const orderIds = orders.map((order) => order.id);
  const itemsResult = await db.query<OrderItemRow>(
    `
      SELECT
        id,
        order_id,
        product_id,
        product_name,
        product_brand,
        product_category,
        product_size,
        unit_price,
        quantity,
        line_total,
        image_url
      FROM operations.order_items
      WHERE order_id = ANY($1::int[])
      ORDER BY id ASC;
    `,
    [orderIds]
  );

  const itemsByOrder = itemsResult.rows.reduce<Record<number, OrderItemRow[]>>((acc, item) => {
    acc[item.order_id] = acc[item.order_id] || [];
    acc[item.order_id].push(item);
    return acc;
  }, {});

  return orders.map((order) => ({
    ...order,
    items: itemsByOrder[order.id] || [],
  }));
};

const getOrderHistory = async (orderId: number, db: Pool | PoolClient = pool) => {
  const result = await db.query<OrderHistoryRow>(
    `
      SELECT
        h.id,
        h.order_id,
        h.event_type,
        h.from_status,
        h.to_status,
        h.note,
        h.created_by,
        u.full_name AS created_by_name,
        h.created_at
      FROM operations.order_status_history h
      LEFT JOIN auth.users u ON u.id = h.created_by
      WHERE h.order_id = $1
      ORDER BY h.created_at DESC, h.id DESC;
    `,
    [orderId]
  );

  return result.rows;
};

const appendOrderHistory = async (
  db: PoolClient,
  orderId: number,
  eventType: string,
  note: string,
  createdBy?: number | null,
  fromStatus?: string | null,
  toStatus?: string | null
) => {
  await db.query(
    `
      INSERT INTO operations.order_status_history (
        order_id,
        event_type,
        from_status,
        to_status,
        note,
        created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6);
    `,
    [orderId, eventType, fromStatus || null, toStatus || null, note, createdBy || null]
  );
};

const restoreOrderStock = async (db: PoolClient, orderId: number) => {
  const itemsResult = await db.query<OrderItemRow>(
    `
      SELECT product_id, quantity
      FROM operations.order_items
      WHERE order_id = $1
      AND product_id IS NOT NULL;
    `,
    [orderId]
  );

  for (const item of itemsResult.rows) {
    await db.query(
      `
        UPDATE inventory.products
        SET stock = stock + $1
        WHERE id = $2;
      `,
      [item.quantity, item.product_id]
    );
  }
};

const getOrderByIdWithItems = async (orderId: number, db: Pool | PoolClient = pool) => {
  const result = await db.query<OrderRow>(
    `
      SELECT
        o.*,
        u.full_name AS client_name,
        u.email AS client_email,
        u.phone AS client_phone,
        COUNT(oi.id)::int AS item_count,
        COALESCE(SUM(oi.quantity), 0)::int AS product_units
      FROM operations.orders o
      LEFT JOIN auth.users u ON u.id = o.client_id
      LEFT JOIN operations.order_items oi ON oi.order_id = o.id
      WHERE o.id = $1
      GROUP BY o.id, u.full_name, u.email, u.phone;
    `,
    [orderId]
  );

  const [order] = await attachItemsToOrders(result.rows, db);

  if (!order) {
    return null;
  }

  return {
    ...order,
    history: await getOrderHistory(order.id, db),
  };
};

export const createOrder = async (req: AuthRequest, res: Response) => {
  const clientId = req.user?.id;

  if (!clientId) {
    return res.status(401).json({ error: 'Sesion invalida. Inicia sesion nuevamente.' });
  }

  const rawItems: IncomingOrderItem[] = Array.isArray(req.body?.items) ? req.body.items : [];
  const customerNotes = String(req.body?.customer_notes || '').trim() || null;

  if (rawItems.length === 0) {
    return res.status(400).json({ error: 'El carrito esta vacio.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await ensureOrdersTables(client);

    const normalizedItems = normalizeItems(rawItems);
    const preparedItems: PreparedOrderItem[] = [];

    for (const item of normalizedItems) {
      const productResult = await client.query<ProductRow>(
        `
          SELECT id, name, brand, category, size, price, stock, image_url
          FROM inventory.products
          WHERE id = $1
          AND is_active = TRUE
          FOR UPDATE;
        `,
        [item.productId]
      );

      const product = productResult.rows[0];

      if (!product) {
        throw new HttpError(404, 'Uno de los productos ya no esta disponible.');
      }

      const stock = Number(product.stock || 0);

      if (stock < item.quantity) {
        throw new HttpError(
          409,
          `No hay stock suficiente para ${product.name}. Disponible: ${stock}.`
        );
      }

      const unitPrice = roundMoney(Number(product.price || 0));
      const lineTotal = roundMoney(unitPrice * item.quantity);

      preparedItems.push({
        product,
        quantity: item.quantity,
        unitPrice,
        lineTotal,
      });
    }

    const subtotal = roundMoney(preparedItems.reduce((sum, item) => sum + item.lineTotal, 0));

    const orderResult = await client.query<OrderRow>(
      `
        INSERT INTO operations.orders (
          client_id,
          status,
          payment_status,
          delivery_method,
          customer_notes,
          subtotal_amount,
          total_amount
        )
        VALUES ($1, 'pending', 'pending', 'pickup', $2, $3, $3)
        RETURNING *;
      `,
      [clientId, customerNotes, subtotal]
    );

    const order = orderResult.rows[0];

    for (const item of preparedItems) {
      await client.query(
        `
          INSERT INTO operations.order_items (
            order_id,
            product_id,
            product_name,
            product_brand,
            product_category,
            product_size,
            unit_price,
            quantity,
            line_total,
            image_url
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);
        `,
        [
          order.id,
          item.product.id,
          item.product.name,
          item.product.brand,
          item.product.category,
          item.product.size,
          item.unitPrice,
          item.quantity,
          item.lineTotal,
          item.product.image_url,
        ]
      );

      await client.query(
        `
          UPDATE inventory.products
          SET stock = stock - $1
          WHERE id = $2;
        `,
        [item.quantity, item.product.id]
      );
    }

    await appendOrderHistory(
      client,
      order.id,
      'created',
      'Pedido registrado desde el carrito del cliente.',
      clientId,
      null,
      'pending'
    );

    const completeOrder = await getOrderByIdWithItems(order.id, client);

    await client.query('COMMIT');

    try {
      await sendOrderConfirmationEmail(completeOrder);
    } catch (mailError) {
      console.error('Error al enviar correo de confirmacion de pedido:', mailError);
    }

    res.status(201).json({
      message: 'Pedido registrado correctamente.',
      order: completeOrder,
    });
  } catch (error) {
    await client.query('ROLLBACK');

    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : 'Error del servidor al registrar el pedido.';

    console.error('ERROR CREANDO PEDIDO:', error);
    res.status(status).json({ error: message });
  } finally {
    client.release();
  }
};

export const getMyOrders = async (req: AuthRequest, res: Response) => {
  const clientId = req.user?.id;

  if (!clientId) {
    return res.status(401).json({ error: 'Sesion invalida.' });
  }

  try {
    await ensureOrdersTables();

    const result = await pool.query<OrderRow>(
      `
        SELECT
          o.*,
          COUNT(oi.id)::int AS item_count,
          COALESCE(SUM(oi.quantity), 0)::int AS product_units
        FROM operations.orders o
        LEFT JOIN operations.order_items oi ON oi.order_id = o.id
        WHERE o.client_id = $1
        GROUP BY o.id
        ORDER BY o.created_at DESC
        LIMIT 50;
      `,
      [clientId]
    );

    const orders = await attachItemsToOrders(result.rows);

    res.json({
      total: orders.length,
      orders,
    });
  } catch (error) {
    console.error('ERROR OBTENIENDO PEDIDOS DEL CLIENTE:', error);
    res.status(500).json({ error: 'Error del servidor al obtener tus compras.' });
  }
};

export const getOrders = async (req: AuthRequest, res: Response) => {
  try {
    await ensureOrdersTables();

    const result = await pool.query<OrderRow>(`
      SELECT
        o.*,
        u.full_name AS client_name,
        u.email AS client_email,
        u.phone AS client_phone,
        COUNT(oi.id)::int AS item_count,
        COALESCE(SUM(oi.quantity), 0)::int AS product_units
      FROM operations.orders o
      LEFT JOIN auth.users u ON u.id = o.client_id
      LEFT JOIN operations.order_items oi ON oi.order_id = o.id
      GROUP BY o.id, u.full_name, u.email, u.phone
      ORDER BY o.created_at DESC
      LIMIT 100;
    `);

    const orders = await attachItemsToOrders(result.rows);

    const summary = orders.reduce(
      (acc, order) => {
        acc.total += Number(order.total_amount || 0);
        acc.units += Number(order.product_units || 0);
        if (order.status === 'pending') acc.pending += 1;
        if (order.status === 'completed') acc.completed += 1;
        return acc;
      },
      { total: 0, units: 0, pending: 0, completed: 0 }
    );

    res.json({
      total: orders.length,
      summary,
      orders,
    });
  } catch (error) {
    console.error('ERROR OBTENIENDO PEDIDOS:', error);
    res.status(500).json({ error: 'Error del servidor al obtener pedidos.' });
  }
};

export const getOrderById = async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);

  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: 'Pedido invalido.' });
  }

  try {
    await ensureOrdersTables();

    const order = await getOrderByIdWithItems(orderId);

    if (!order) {
      return res.status(404).json({ error: 'Pedido no encontrado.' });
    }

    res.json(order);
  } catch (error) {
    console.error('ERROR OBTENIENDO PEDIDO:', error);
    res.status(500).json({ error: 'Error del servidor al obtener el pedido.' });
  }
};

export const updateOrderStatus = async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);
  const status = String(req.body?.status || '').trim() as OrderStatus;

  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: 'Pedido invalido.' });
  }

  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Estado de pedido invalido.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await ensureOrdersTables(client);

    const currentResult = await client.query<OrderRow>(
      'SELECT id, status FROM operations.orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );

    const currentOrder = currentResult.rows[0];

    if (!currentOrder) {
      throw new HttpError(404, 'Pedido no encontrado.');
    }

    if (currentOrder.status === 'canceled' && status !== 'canceled') {
      throw new HttpError(409, 'No se puede reactivar un pedido cancelado desde aqui.');
    }

    if (status === 'canceled' && currentOrder.status !== 'canceled') {
      await restoreOrderStock(client, orderId);
    }

    await client.query(
      `
        UPDATE operations.orders
        SET status = $1,
            payment_status = CASE WHEN $1 = 'canceled' THEN 'canceled' ELSE payment_status END,
            updated_at = NOW()
        WHERE id = $2;
      `,
      [status, orderId]
    );

    if (currentOrder.status !== status) {
      const historyNote =
        status === 'canceled'
          ? 'Pedido cancelado desde administracion. Stock restaurado.'
          : `Estado actualizado a ${status}.`;

      await appendOrderHistory(
        client,
        orderId,
        'status',
        historyNote,
        req.user?.id || null,
        currentOrder.status,
        status
      );
    }

    const order = await getOrderByIdWithItems(orderId, client);

    await client.query('COMMIT');

    res.json({
      message: 'Estado del pedido actualizado.',
      order,
    });
  } catch (error) {
    await client.query('ROLLBACK');

    const httpStatus = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : 'Error del servidor al actualizar pedido.';

    console.error('ERROR ACTUALIZANDO PEDIDO:', error);
    res.status(httpStatus).json({ error: message });
  } finally {
    client.release();
  }
};

export const updateOrderDetails = async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);

  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: 'Pedido invalido.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await ensureOrdersTables(client);

    const currentResult = await client.query<OrderRow>(
      'SELECT * FROM operations.orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );

    const currentOrder = currentResult.rows[0];

    if (!currentOrder) {
      throw new HttpError(404, 'Pedido no encontrado.');
    }

    const paymentStatus = req.body?.payment_status;
    const deliveryMethod = req.body?.delivery_method;

    if (paymentStatus !== undefined && !validPaymentStatuses.includes(paymentStatus)) {
      throw new HttpError(400, 'Estado de pago invalido.');
    }

    if (deliveryMethod !== undefined && !validDeliveryMethods.includes(deliveryMethod)) {
      throw new HttpError(400, 'Metodo de entrega invalido.');
    }

    const paymentMethod = normalizeOptionalText(req.body?.payment_method);
    const paymentReference = normalizeOptionalText(req.body?.payment_reference);
    const deliveryAddress = normalizeOptionalText(req.body?.delivery_address);
    const adminNotes = normalizeOptionalText(req.body?.admin_notes);
    const requestedPaidAt = parseOptionalDate(req.body?.paid_at);

    const nextPaymentStatus = (paymentStatus || currentOrder.payment_status) as PaymentStatus;
    const nextDeliveryMethod = (deliveryMethod || currentOrder.delivery_method) as DeliveryMethod;
    const nextPaymentMethod =
      paymentMethod === undefined ? currentOrder.payment_method : paymentMethod;
    const nextPaymentReference =
      paymentReference === undefined ? currentOrder.payment_reference : paymentReference;
    const nextDeliveryAddress =
      deliveryAddress === undefined ? currentOrder.delivery_address : deliveryAddress;
    const nextAdminNotes = adminNotes === undefined ? currentOrder.admin_notes : adminNotes;

    let nextPaidAmount =
      req.body?.paid_amount === undefined
        ? roundMoney(Number(currentOrder.paid_amount || 0))
        : parseMoney(req.body.paid_amount);

    let nextPaidAt =
      requestedPaidAt === undefined
        ? currentOrder.paid_at
        : requestedPaidAt;

    if (nextPaymentStatus === 'paid') {
      if (req.body?.paid_amount === undefined || nextPaidAmount === 0) {
        nextPaidAmount = roundMoney(Number(currentOrder.total_amount || 0));
      }

      if (!nextPaidAt) {
        nextPaidAt = new Date();
      }
    }

    if (nextPaymentStatus === 'pending') {
      nextPaidAmount = 0;
      nextPaidAt = null;
    }

    await client.query(
      `
        UPDATE operations.orders
        SET payment_status = $1,
            payment_method = $2,
            payment_reference = $3,
            paid_amount = $4,
            paid_at = $5,
            delivery_method = $6,
            delivery_address = $7,
            admin_notes = $8,
            updated_at = NOW()
        WHERE id = $9;
      `,
      [
        nextPaymentStatus,
        nextPaymentMethod,
        nextPaymentReference,
        nextPaidAmount,
        nextPaidAt,
        nextDeliveryMethod,
        nextDeliveryAddress,
        nextAdminNotes,
        orderId,
      ]
    );

    const historyNotes: string[] = [];

    if (
      currentOrder.payment_status !== nextPaymentStatus ||
      currentOrder.payment_method !== nextPaymentMethod ||
      currentOrder.payment_reference !== nextPaymentReference ||
      Number(currentOrder.paid_amount || 0) !== Number(nextPaidAmount || 0)
    ) {
      historyNotes.push(
        `Pago actualizado: ${nextPaymentStatus}${nextPaymentMethod ? ` via ${nextPaymentMethod}` : ''}.`
      );
    }

    if (
      currentOrder.delivery_method !== nextDeliveryMethod ||
      currentOrder.delivery_address !== nextDeliveryAddress
    ) {
      historyNotes.push(
        `Entrega actualizada: ${nextDeliveryMethod === 'delivery' ? 'entrega a domicilio' : 'recoger en local'}.`
      );
    }

    if (currentOrder.admin_notes !== nextAdminNotes) {
      historyNotes.push('Nota interna actualizada.');
    }

    if (historyNotes.length > 0) {
      await appendOrderHistory(
        client,
        orderId,
        'details',
        historyNotes.join(' '),
        req.user?.id || null,
        null,
        null
      );
    }

    const order = await getOrderByIdWithItems(orderId, client);

    await client.query('COMMIT');

    res.json({
      message: 'Detalle del pedido actualizado.',
      order,
    });
  } catch (error) {
    await client.query('ROLLBACK');

    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : 'Error del servidor al actualizar pedido.';

    console.error('ERROR ACTUALIZANDO DETALLE DE PEDIDO:', error);
    res.status(status).json({ error: message });
  } finally {
    client.release();
  }
};

export const cancelMyOrder = async (req: AuthRequest, res: Response) => {
  const orderId = Number(req.params.id);
  const clientId = req.user?.id;

  if (!clientId) {
    return res.status(401).json({ error: 'Sesion invalida.' });
  }

  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: 'Pedido invalido.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await ensureOrdersTables(client);

    const currentResult = await client.query<OrderRow>(
      `
        SELECT id, client_id, status
        FROM operations.orders
        WHERE id = $1
        AND client_id = $2
        FOR UPDATE;
      `,
      [orderId, clientId]
    );

    const currentOrder = currentResult.rows[0];

    if (!currentOrder) {
      throw new HttpError(404, 'Pedido no encontrado.');
    }

    if (currentOrder.status === 'completed') {
      throw new HttpError(409, 'Un pedido completado no puede cancelarse desde el portal.');
    }

    if (currentOrder.status !== 'canceled') {
      await restoreOrderStock(client, orderId);
    }

    await client.query(
      `
        UPDATE operations.orders
        SET status = 'canceled',
            payment_status = 'canceled',
            updated_at = NOW()
        WHERE id = $1;
      `,
      [orderId]
    );

    if (currentOrder.status !== 'canceled') {
      await appendOrderHistory(
        client,
        orderId,
        'status',
        'Pedido cancelado por el cliente. Stock restaurado.',
        clientId,
        currentOrder.status,
        'canceled'
      );
    }

    const order = await getOrderByIdWithItems(orderId, client);

    await client.query('COMMIT');

    res.json({
      message: 'Pedido cancelado correctamente.',
      order,
    });
  } catch (error) {
    await client.query('ROLLBACK');

    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : 'Error del servidor al cancelar pedido.';

    console.error('ERROR CANCELANDO PEDIDO:', error);
    res.status(status).json({ error: message });
  } finally {
    client.release();
  }
};
