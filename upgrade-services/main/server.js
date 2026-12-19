const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const { identity, admin, guard, hash } = require("../shared/security");

const app = express();

const CONFIG = {
  port: Number(process.env.PORT) || 4001,
  mongoDb: process.env.MONGO_DB || "canteen_db",
  menuCollection: process.env.MENU_COLLECTION || "menuitems",
  orderCollection: process.env.ORDER_COLLECTION || "orders",
  fifoVisibleLimit: Math.max(1, Number(process.env.FIFO_VISIBLE_LIMIT) || 3),
  maxItemQty: 99,
  maxStock: 1000000,
  maxPrice: 10000000,
  timezone: process.env.APP_TIMEZONE || "Asia/Jakarta",
};

const client = new MongoClient(process.env.MONGO_URI, {
  serverSelectionTimeoutMS: 3000,
});

const db = client.db(CONFIG.mongoDb);
const menus = db.collection(CONFIG.menuCollection);
const orders = db.collection(CONFIG.orderCollection);
const reconLogs = db.collection("reconciliation_logs");
const api = "/api/canteen";

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "128kb" }), guard);
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// ==========================================
// FUNGSI PENDUKUNG
// ==========================================

const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res)).catch(next);

const oid = (x) =>
  typeof x === "string" && /^[a-f0-9]{24}$/i.test(x) ? new ObjectId(x) : null;

const positive = (x) => Number.isSafeInteger(x) && x > 0;

const validStock = (x) =>
  Number.isSafeInteger(x) && x >= 0 && x <= CONFIG.maxStock;

const validMenu = (b) =>
  validStock(b.stock) &&
  typeof b.name === "string" &&
  b.name.trim() &&
  b.name.length <= 100 &&
  positive(b.price) &&
  b.price <= CONFIG.maxPrice &&
  ["Food", "Beverage"].includes(b.category);

const clean = (o, queueMeta = null) => {
  if (!o) return o;

  const {
    accessHash,
    ownerId,
    rawQrisPayload,
    stockTracked,
    stockReleasePending,
    ...rest
  } = o;

  const paymentMode =
    rawQrisPayload === "CASH-MANUAL"
      ? "CASH"
      : rawQrisPayload === "QRIS-STATIC-MANUAL"
        ? "QRIS"
        : rawQrisPayload === "DEMO-NOT-A-PAYMENT"
          ? "DEMO"
          : "LEGACY";

  return {
    ...rest,
    paymentMode,
    ...(queueMeta ? queueMeta : {}),
  };
};

// Hitung posisi FIFO & apakah pesanan sudah masuk antrean dapur yang tampil
async function getQueueState(order) {
  if (!order || !["QUEUED", "COOKING"].includes(order.orderStatus)) {
    return {
      queuePosition: null,
      fifoVisibleLimit: CONFIG.fifoVisibleLimit,
      inCookQueue: false,
      ordersAheadOfCookQueue: 0,
      canCustomerCancel: false,
    };
  }

  const aheadCount = await orders.countDocuments({
    orderStatus: { $in: ["QUEUED", "COOKING"] },
    $or: [
      { createdAt: { $lt: order.createdAt } },
      { createdAt: order.createdAt, _id: { $lt: order._id } },
    ],
  });

  const queuePosition = aheadCount + 1;
  const inCookQueue =
    order.orderStatus === "COOKING" ||
    queuePosition <= CONFIG.fifoVisibleLimit;
  const ordersAheadOfCookQueue = Math.max(
    0,
    queuePosition - CONFIG.fifoVisibleLimit
  );

  // Pelanggan boleh membatalkan mandiri selama pesanan BELUM masuk antrean FIFO dapur
  const canCustomerCancel =
    order.orderStatus === "QUEUED" && !inCookQueue;

  return {
    queuePosition,
    fifoVisibleLimit: CONFIG.fifoVisibleLimit,
    inCookQueue,
    ordersAheadOfCookQueue,
    canCustomerCancel,
  };
}

// ==========================================
// HEALTH CHECK
// ==========================================

app.get(
  api + "/health",
  wrap(async (req, res) => {
    await db.command({ ping: 1 });
    res.json({
      status: "ok",
      database: "MongoDB",
      fifoVisibleLimit: CONFIG.fifoVisibleLimit,
    });
  })
);

// ==========================================
// MENGAMBIL DAFTAR MENU
// ==========================================

app.get(
  api + "/menu",
  wrap(async (req, res) => {
    const data = await menus
      .find({ isAvailable: true }, { projection: { stockHolds: 0 } })
      .sort({ name: 1 })
      .limit(500)
      .toArray();

    res.json(data);
  })
);

// ==========================================
// MENAMBAHKAN MENU DAN STOK
// ==========================================

app.post(
  api + "/menu",
  admin,
  wrap(async (req, res) => {
    const b = req.body || {};

    if (!validMenu(b)) {
      return res.status(400).json({ error: "Data menu tidak valid" });
    }

    const now = new Date();
    const item = {
      name: b.name.trim(),
      price: b.price,
      category: b.category,
      stock: b.stock,
      isAvailable: true,
      createdAt: now,
      updatedAt: now,
    };

    const result = await menus.insertOne(item);
    res.status(201).json({
      item: { ...item, _id: result.insertedId },
    });
  })
);

// ==========================================
// EDIT MENU DAN STOK
// ==========================================

app.patch(
  api + "/menu/:id",
  admin,
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    const b = req.body || {};

    if (
      !id ||
      !validMenu(b) ||
      !(b.expectedStock === null || validStock(b.expectedStock))
    ) {
      return res.status(400).json({ error: "Data menu atau stok tidak valid" });
    }

    const result = await menus.updateOne(
      {
        _id: id,
        isAvailable: true,
        stock: b.expectedStock,
      },
      {
        $set: {
          name: b.name.trim(),
          price: b.price,
          category: b.category,
          stock: b.stock,
          updatedAt: new Date(),
        },
      }
    );

    if (!result.matchedCount) {
      return res.status(409).json({
        error: "Stok berubah atau menu tidak tersedia. Muat ulang sebelum menyimpan.",
      });
    }

    res.json({ ok: true });
  })
);

// ==========================================
// HAPUS MENU
// ==========================================

app.delete(
  api + "/menu/:id",
  admin,
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: "ID salah" });

    const result = await menus.updateOne(
      { _id: id },
      { $set: { isAvailable: false, updatedAt: new Date() } }
    );

    if (!result.matchedCount) {
      return res.status(404).json({ error: "Menu tidak ditemukan" });
    }

    res.json({ ok: true });
  })
);

// ==========================================
// MENGEMBALIKAN STOK PESANAN BATAL
// ==========================================

async function releaseStock(order) {
  if (!order.stockTracked) return;

  const marker = "stockHolds." + String(order._id);

  for (const item of order.items || []) {
    await menus.updateOne(
      {
        _id: item.menuItemId,
        [marker]: item.quantity,
      },
      {
        $inc: { stock: item.quantity },
        $unset: { [marker]: "" },
        $set: { updatedAt: new Date() },
      }
    );
  }

  await orders.updateOne(
    { _id: order._id, orderStatus: "CANCELLED" },
    { $set: { stockReleasePending: false } }
  );
}

// ==========================================
// PEMULIHAN STOK
// ==========================================

async function abortDraft(id) {
  await orders.updateOne(
    { _id: id, orderStatus: "STOCK_PENDING" },
    {
      $set: {
        orderStatus: "CANCELLED",
        stockReleasePending: true,
        updatedAt: new Date(),
      },
    }
  );

  const order = await orders.findOne({
    _id: id,
    orderStatus: "CANCELLED",
    stockReleasePending: true,
  });

  if (order) await releaseStock(order);
}

async function recoverReservations() {
  for await (const order of orders.find({ orderStatus: "STOCK_PENDING" })) {
    await abortDraft(order._id);
  }

  for await (const order of orders.find({
    orderStatus: "CANCELLED",
    stockReleasePending: true,
  })) {
    await releaseStock(order);
  }
}

// ==========================================
// MEMBUAT PESANAN BARU
// ==========================================

app.post(
  api + "/orders",
  wrap(async (req, res) => {
    const b = req.body || {};

    if (
      typeof b.customerName !== "string" ||
      !b.customerName.trim() ||
      b.customerName.length > 100 ||
      !Array.isArray(b.items) ||
      !b.items.length ||
      b.items.length > 100 ||
      !["CASH", "QRIS"].includes(b.paymentMode)
    ) {
      return res.status(400).json({ error: "Pesanan tidak valid" });
    }

    const requested = new Map();

    for (const item of b.items) {
      const id = oid(item?.menuItemId);
      if (!id || !positive(item.quantity) || item.quantity > CONFIG.maxItemQty) {
        return res.status(400).json({ error: "Jumlah item tidak valid" });
      }

      const key = String(id);
      const quantity = (requested.get(key) || 0) + item.quantity;
      if (quantity > CONFIG.maxItemQty) {
        return res.status(400).json({ error: `Maksimal ${CONFIG.maxItemQty} per item` });
      }
      requested.set(key, quantity);
    }

    const items = [];
    let totalAmount = 0;

    for (const [key, quantity] of requested) {
      const id = oid(key);
      const menu = await menus.findOne({ _id: id, isAvailable: true });

      if (!menu || !positive(menu.price)) {
        return res.status(409).json({ error: "Menu tidak tersedia" });
      }

      if (!validStock(menu.stock) || menu.stock < quantity) {
        return res.status(409).json({
          error: "Stok " + menu.name + " tidak cukup. Muat ulang menu.",
        });
      }

      items.push({
        menuItemId: id,
        name: menu.name,
        price: menu.price,
        quantity,
      });

      totalAmount += menu.price * quantity;
    }

    if (!positive(totalAmount) || totalAmount !== b.totalAmount) {
      return res.status(409).json({ error: "Harga menu berubah. Muat ulang menu." });
    }

    const access = crypto.randomBytes(32).toString("hex");
    const now = new Date();
    const id = new ObjectId();
    const marker = "stockHolds." + String(id);

    const order = {
      _id: id,
      customerName: b.customerName.trim(),
      items,
      totalAmount,
      orderStatus: "STOCK_PENDING",
      paymentStatus: "UNPAID",
      rawQrisPayload:
        b.paymentMode === "CASH" ? "CASH-MANUAL" : "QRIS-STATIC-MANUAL",
      ownerId: null,
      accessHash: hash(access),
      stockTracked: true,
      stockReleasePending: false,
      createdAt: now,
      updatedAt: now,
    };

    await orders.insertOne(order);

    try {
      for (const item of items) {
        const result = await menus.updateOne(
          {
            _id: item.menuItemId,
            isAvailable: true,
            price: item.price,
            name: item.name,
            stock: { $gte: item.quantity },
            [marker]: { $exists: false },
          },
          {
            $inc: { stock: -item.quantity },
            $set: { [marker]: item.quantity, updatedAt: new Date() },
          }
        );

        if (!result.modifiedCount) {
          await abortDraft(id);
          return res.status(409).json({
            error:
              "Stok atau harga " +
              item.name +
              " berubah. Silakan periksa keranjang.",
          });
        }
      }

      const result = await orders.updateOne(
        { _id: id, orderStatus: "STOCK_PENDING" },
        { $set: { orderStatus: "QUEUED", updatedAt: new Date() } }
      );

      if (!result.modifiedCount) {
        throw new Error("Order finalization failed");
      }
    } catch (error) {
      try {
        await abortDraft(id);
      } catch (rollback) {
        console.error("Stock recovery required:", String(id), rollback.message);
      }
      throw error;
    }

    const finalized = { ...order, orderStatus: "QUEUED" };
    const queueMeta = await getQueueState(finalized);

    res.status(201).json({
      order: clean(finalized, queueMeta),
      accessKey: access,
    });
  })
);

// ==========================================
// HAK AKSES PESANAN
// ==========================================

function accessFilter(req) {
  const user = identity(req);
  const key = req.get("x-order-key");
  const or = [];

  if (user?.sub) or.push({ ownerId: user.sub });
  if (typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) {
    or.push({ accessHash: hash(key) });
  }
  if (user?.role === "admin") return {};
  return or.length ? { $or: or } : { _id: null };
}

// ==========================================
// ANTREAN DAPUR FIFO (HANYA N TERDEPAN)
// ==========================================

app.get(
  api + "/orders/fifo",
  admin,
  wrap(async (req, res) => {
    const activeAll = await orders
      .find({ orderStatus: { $in: ["QUEUED", "COOKING"] } })
      .sort({ createdAt: 1, _id: 1 })
      .limit(500)
      .toArray();

    const visible = activeAll.slice(0, CONFIG.fifoVisibleLimit);
    const waitingCount = Math.max(0, activeAll.length - visible.length);

    res.json({
      orders: visible.map((o, idx) =>
        clean(o, {
          queuePosition: idx + 1,
          fifoVisibleLimit: CONFIG.fifoVisibleLimit,
          inCookQueue: true,
          ordersAheadOfCookQueue: 0,
          canCustomerCancel: false,
        })
      ),
      waitingCount,
      totalActive: activeAll.length,
      fifoLimit: CONFIG.fifoVisibleLimit,
    });
  })
);

// ==========================================
// RIWAYAT TRANSAKSI
// ==========================================

app.get(
  api + "/orders/completed",
  admin,
  wrap(async (req, res) => {
    const history = await orders
      .find({ orderStatus: "COMPLETED" })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();

    res.json(history.map((o) => clean(o)));
  })
);

// ==========================================
// STATUS PESANAN PELANGGAN
// ==========================================

app.get(
  api + "/orders/:id",
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(404).json({ error: "Pesanan tidak ditemukan" });

    const order = await orders.findOne({
      $and: [{ _id: id }, accessFilter(req)],
    });

    if (!order) {
      return res.status(404).json({
        error: "Pesanan tidak ditemukan atau akses tidak tersedia",
      });
    }

    const queueMeta = await getQueueState(order);
    res.json(clean(order, queueMeta));
  })
);

// ==========================================
// MEMBATALKAN PESANAN
// ==========================================

app.post(
  api + "/orders/:id/cancel",
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: "ID salah" });

    const user = identity(req);
    const isAdmin = user?.role === "admin";

    const existing = await orders.findOne({
      $and: [{ _id: id }, accessFilter(req)],
    });

    if (!existing) {
      return res.status(404).json({
        error: "Pesanan tidak ditemukan atau akses tidak tersedia",
      });
    }

    if (existing.orderStatus === "CANCELLED") {
      return res.json({ ok: true, alreadyCancelled: true });
    }

    if (existing.orderStatus !== "QUEUED") {
      return res.status(409).json({
        error: "Pesanan sudah dimasak atau selesai sehingga tidak dapat dibatalkan.",
      });
    }

    if (!isAdmin) {
      const qState = await getQueueState(existing);
      if (qState.inCookQueue) {
        return res.status(409).json({
          error:
            "Pesanan sudah masuk ke antrean FIFO dapur dan tidak dapat dibatalkan sendiri.",
        });
      }
    } else if (existing.paymentStatus === "PAID") {
      return res.status(409).json({
        error: "Pesanan sudah lunas dan berada di antrean dapur.",
      });
    }

    const needRefund = existing.paymentStatus === "PAID";

    const cancelled = await orders.findOneAndUpdate(
      {
        $and: [
          { _id: id, orderStatus: "QUEUED" },
          accessFilter(req),
        ],
      },
      {
        $set: {
          orderStatus: "CANCELLED",
          stockReleasePending: true,
          cancelledBy: isAdmin ? "ADMIN" : "CUSTOMER_PRE_QUEUE",
          ...(needRefund ? { refundStatus: "PENDING_REFUND" } : {}),
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" }
    );

    if (!cancelled) {
      return res.status(409).json({
        error: "Pesanan tidak dapat dibatalkan karena statusnya baru saja berubah.",
      });
    }

    if (cancelled.stockReleasePending) {
      if (cancelled.stockTracked) {
        await releaseStock(cancelled);
      } else {
        await orders.updateOne(
          { _id: id },
          { $set: { stockReleasePending: false } }
        );
      }
    }

    res.json({ ok: true, refundRequired: needRefund });
  })
);

// ==========================================
// KONFIRMASI PEMBAYARAN DAN STATUS DAPUR
// ==========================================

app.patch(
  api + "/orders/:id/status",
  admin,
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    const { orderStatus, paymentStatus } = req.body || {};

    if (!id) return res.status(400).json({ error: "ID salah" });

    let filter = { _id: id };
    let set = { updatedAt: new Date() };

    if (paymentStatus === "PAID" && !orderStatus) {
      Object.assign(filter, {
        orderStatus: "QUEUED",
        paymentStatus: "UNPAID",
        rawQrisPayload: { $in: ["CASH-MANUAL", "QRIS-STATIC-MANUAL"] },
      });
      set.paymentStatus = "PAID";
      set.paidAt = new Date();
    } else if (
      !paymentStatus &&
      ["COOKING", "COMPLETED"].includes(orderStatus)
    ) {
      Object.assign(filter, {
        orderStatus: orderStatus === "COOKING" ? "QUEUED" : "COOKING",
        paymentStatus: "PAID",
      });
      set.orderStatus = orderStatus;
      if (orderStatus === "COMPLETED") set.completedAt = new Date();
    } else {
      return res.status(400).json({ error: "Perubahan status tidak valid" });
    }

    const result = await orders.updateOne(filter, { $set: set });
    if (!result.modifiedCount) {
      return res.status(409).json({
        error: "Status sudah berubah atau pembayaran belum dikonfirmasi",
      });
    }

    if (paymentStatus === "PAID") {
      try {
        const order = await orders.findOne({ _id: id });
        if (order?.stockTracked) {
          for (const item of order.items) {
            await menus.updateOne(
              { _id: item.menuItemId },
              { $unset: { ["stockHolds." + String(id)]: "" } }
            );
          }
        }
      } catch (error) {
        console.error("Stock marker cleanup:", error.message);
      }
    }

    res.json({ ok: true });
  })
);

// ==========================================
// GRAFIK PENJUALAN HARIAN, MINGGUAN, BULANAN
// ==========================================

const HOUR = 3600000;
const DAY = 24 * HOUR;
const WIB = 7 * HOUR;

function reportPeriod(period, now = new Date()) {
  const shifted = new Date(now.getTime() + WIB);
  const midnight = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate()
  );

  let start = midnight;
  let end = midnight + DAY;
  let step = HOUR;
  let format = "%Y-%m-%d %H:00";

  if (period === "week") {
    start = midnight - ((shifted.getUTCDay() + 6) % 7) * DAY;
    end = start + 7 * DAY;
    step = DAY;
    format = "%Y-%m-%d";
  }

  if (period === "month") {
    start = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1);
    end = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 1);
    step = DAY;
    format = "%Y-%m-%d";
  }

  const bins = [];
  for (let t = start; t < end; t += step) {
    const date = new Date(t);
    const iso = date.toISOString();
    const key =
      step === HOUR
        ? iso.slice(0, 10) + " " + iso.slice(11, 13) + ":00"
        : iso.slice(0, 10);
    const label =
      step === HOUR
        ? iso.slice(11, 13) + ":00"
        : iso.slice(8, 10) + "/" + iso.slice(5, 7);

    bins.push({ key, label, revenue: 0, count: 0, units: 0 });
  }

  return {
    start: new Date(start - WIB),
    end: new Date(end - WIB),
    format,
    bins,
  };
}

app.get(
  api + "/admin/sales",
  admin,
  wrap(async (req, res) => {
    const period = req.query.period || "day";
    if (!["day", "week", "month"].includes(period)) {
      return res.status(400).json({ error: "Periode tidak valid" });
    }

    const p = reportPeriod(period);
    const rows = await orders
      .aggregate([
        {
          $match: {
            orderStatus: "COMPLETED",
            paymentStatus: "PAID",
            rawQrisPayload: { $ne: "DEMO-NOT-A-PAYMENT" },
          },
        },
        {
          $set: {
            reportDate: {
              $convert: {
                input: {
                  $ifNull: [
                    "$completedAt",
                    { $ifNull: ["$updatedAt", "$createdAt"] },
                  ],
                },
                to: "date",
                onError: null,
                onNull: null,
              },
            },
          },
        },
        {
          $match: {
            reportDate: { $gte: p.start, $lt: p.end },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: p.format,
                date: "$reportDate",
                timezone: CONFIG.timezone,
              },
            },
            revenue: { $sum: "$totalAmount" },
            count: { $sum: 1 },
            units: { $sum: { $sum: "$items.quantity" } },
          },
        },
      ])
      .toArray();

    const map = new Map(rows.map((row) => [row._id, row]));
    const bins = p.bins.map((bin) => {
      const row = map.get(bin.key);
      return row
        ? { ...bin, revenue: row.revenue, count: row.count, units: row.units }
        : bin;
    });

    const totals = bins.reduce(
      (total, bin) => ({
        revenue: total.revenue + bin.revenue,
        count: total.count + bin.count,
        units: total.units + bin.units,
      }),
      { revenue: 0, count: 0, units: 0 }
    );

    res.json({
      period,
      timezone: CONFIG.timezone,
      start: p.start,
      end: p.end,
      bins,
      totals,
    });
  })
);

// ==========================================
// REKONSILIASI DATABASE & INTEGRITAS STOK / KEUANGAN
// ==========================================

async function runReconciliationAudit() {
  const [allMenus, allOrders, lastRecon] = await Promise.all([
    menus.find({}).toArray(),
    orders.find({}).toArray(),
    reconLogs.find({}).sort({ ranAt: -1 }).limit(1).toArray(),
  ]);

  const orderMap = new Map(allOrders.map((o) => [String(o._id), o]));
  const discrepancies = [];

  let grossPaidAmount = 0;
  let completedPaidRevenue = 0;
  let activeUnpaidAmount = 0;
  let pendingRefundAmount = 0;
  let activeCookQueueCount = 0;
  let waitingPreQueueCount = 0;

  const activeOrders = allOrders
    .filter((o) => ["QUEUED", "COOKING"].includes(o.orderStatus))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  activeOrders.forEach((o, idx) => {
    if (o.orderStatus === "COOKING" || idx < CONFIG.fifoVisibleLimit) {
      activeCookQueueCount++;
    } else {
      waitingPreQueueCount++;
    }
  });

  for (const o of allOrders) {
    const idStr = String(o._id);
    const isDemo = o.rawQrisPayload === "DEMO-NOT-A-PAYMENT";

    if (!isDemo) {
      if (o.paymentStatus === "PAID") {
        grossPaidAmount += Number(o.totalAmount) || 0;
        if (o.orderStatus === "COMPLETED") {
          completedPaidRevenue += Number(o.totalAmount) || 0;
        }
        if (o.orderStatus === "CANCELLED") {
          pendingRefundAmount += Number(o.totalAmount) || 0;
        }
      } else if (["QUEUED", "COOKING"].includes(o.orderStatus)) {
        activeUnpaidAmount += Number(o.totalAmount) || 0;
      }
    }

    // 1. Cek kecocokan totalAmount vs sum(items)
    const computedSum = (o.items || []).reduce(
      (acc, it) => acc + (Number(it.price) || 0) * (Number(it.quantity) || 0),
      0
    );
    if (computedSum !== o.totalAmount) {
      discrepancies.push({
        type: "AMOUNT_MISMATCH",
        severity: "high",
        orderId: idStr,
        detail: `Total tersimpan ${o.totalAmount} != kalkulasi item ${computedSum}`,
        autoFixable: false,
      });
    }

    // 2. Cek pesanan dimasak/selesai tapi belum lunas
    if (
      ["COOKING", "COMPLETED"].includes(o.orderStatus) &&
      o.paymentStatus !== "PAID"
    ) {
      discrepancies.push({
        type: "UNPAID_FULFILLMENT",
        severity: "high",
        orderId: idStr,
        detail: `Status ${o.orderStatus} namun paymentStatus=${o.paymentStatus}`,
        autoFixable: false,
      });
    }

    // 3. Cek pembatalan yang belum melepas stok
    if (
      o.orderStatus === "CANCELLED" &&
      o.stockTracked &&
      o.stockReleasePending
    ) {
      discrepancies.push({
        type: "UNRELEASED_CANCELLED_STOCK",
        severity: "medium",
        orderId: idStr,
        detail: "Pesanan dibatalkan tetapi stok belum dikembalikan ke menu",
        autoFixable: true,
      });
    }

    // 4. Cek draft STOCK_PENDING menggantung (> 2 menit)
    if (
      o.orderStatus === "STOCK_PENDING" &&
      Date.now() - new Date(o.createdAt).getTime() > 120000
    ) {
      discrepancies.push({
        type: "STALE_STOCK_PENDING",
        severity: "medium",
        orderId: idStr,
        detail: "Draft reservasi stok menggantung > 2 menit",
        autoFixable: true,
      });
    }

    // 5. Cek pembatalan berbayar yang butuh tindak lanjut refund kasir
    if (
      o.orderStatus === "CANCELLED" &&
      o.paymentStatus === "PAID" &&
      o.refundStatus === "PENDING_REFUND"
    ) {
      discrepancies.push({
        type: "PENDING_CUSTOMER_REFUND",
        severity: "medium",
        orderId: idStr,
        detail: `Pesanan dibatalkan sebelum antrean dapur tetapi sudah PAID (Rp ${o.totalAmount})`,
        autoFixable: false,
      });
    }
  }

  // 6. Cek integritas stok & orphaned stockHolds pada koleksi menu
  let totalHeldUnits = 0;
  for (const m of allMenus) {
    const menuIdStr = String(m._id);
    if (typeof m.stock === "number" && m.stock < 0) {
      discrepancies.push({
        type: "NEGATIVE_STOCK",
        severity: "high",
        menuId: menuIdStr,
        detail: `Menu "${m.name}" memiliki stok negatif (${m.stock})`,
        autoFixable: true,
      });
    }

    const holds = m.stockHolds || {};
    for (const [holdOrderId, qty] of Object.entries(holds)) {
      totalHeldUnits += Number(qty) || 0;
      const ord = orderMap.get(holdOrderId);
      const isOrphaned =
        !ord ||
        ord.paymentStatus === "PAID" ||
        ["COMPLETED", "CANCELLED"].includes(ord.orderStatus);

      if (isOrphaned) {
        discrepancies.push({
          type: "ORPHANED_STOCK_HOLD",
          severity: "low",
          menuId: menuIdStr,
          orderId: holdOrderId,
          detail: `Hold ${qty} unit pada "${m.name}" untuk order ${holdOrderId} (${ord ? ord.orderStatus + "/" + ord.paymentStatus : "HILANG"})`,
          autoFixable: true,
        });
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    healthy: discrepancies.length === 0,
    discrepancyCount: discrepancies.length,
    autoFixableCount: discrepancies.filter((d) => d.autoFixable).length,
    summary: {
      totalMenus: allMenus.length,
      availableMenus: allMenus.filter((m) => m.isAvailable).length,
      totalOrders: allOrders.length,
      activeCookQueueCount,
      waitingPreQueueCount,
      fifoVisibleLimit: CONFIG.fifoVisibleLimit,
      totalHeldUnits,
      grossPaidAmount,
      completedPaidRevenue,
      activeUnpaidAmount,
      pendingRefundAmount,
    },
    lastReconciledAt: lastRecon[0]?.ranAt || null,
    discrepancies,
  };
}

app.get(
  api + "/admin/reconcile",
  admin,
  wrap(async (req, res) => {
    const report = await runReconciliationAudit();
    res.json(report);
  })
);

app.post(
  api + "/admin/reconcile/fix",
  admin,
  wrap(async (req, res) => {
    const before = await runReconciliationAudit();
    let fixedActions = 0;

    // 1. Pulihkan draft STOCK_PENDING stale & pembatalan yang belum melepas stok
    for await (const order of orders.find({
      orderStatus: "STOCK_PENDING",
      createdAt: { $lt: new Date(Date.now() - 120000) },
    })) {
      await abortDraft(order._id);
      fixedActions++;
    }

    for await (const order of orders.find({
      orderStatus: "CANCELLED",
      stockReleasePending: true,
    })) {
      await releaseStock(order);
      fixedActions++;
    }

    // 2. Bersihkan orphaned stockHolds & perbaiki stok negatif
    const allMenus = await menus.find({}).toArray();
    for (const m of allMenus) {
      if (typeof m.stock === "number" && m.stock < 0) {
        await menus.updateOne(
          { _id: m._id },
          { $set: { stock: 0, updatedAt: new Date() } }
        );
        fixedActions++;
      }

      const holds = m.stockHolds || {};
      const unsetFields = {};
      for (const holdOrderId of Object.keys(holds)) {
        const id = oid(holdOrderId);
        const ord = id ? await orders.findOne({ _id: id }) : null;
        if (
          !ord ||
          ord.paymentStatus === "PAID" ||
          ["COMPLETED", "CANCELLED"].includes(ord.orderStatus)
        ) {
          unsetFields["stockHolds." + holdOrderId] = "";
          fixedActions++;
        }
      }

      if (Object.keys(unsetFields).length > 0) {
        await menus.updateOne(
          { _id: m._id },
          { $unset: unsetFields, $set: { updatedAt: new Date() } }
        );
      }
    }

    const after = await runReconciliationAudit();

    await reconLogs.insertOne({
      ranAt: new Date(),
      byAdmin: req.user?.sub || "unknown",
      fixedActions,
      beforeDiscrepancies: before.discrepancyCount,
      afterDiscrepancies: after.discrepancyCount,
    });

    res.json({
      ok: true,
      fixedActions,
      report: after,
    });
  })
);

// ==========================================
// DATABASE INTERNAL ADMIN
// ==========================================

app.get(
  api + "/admin/database",
  admin,
  wrap(async (req, res) => {
    const [menuData, orderData, menuCount, orderCount] = await Promise.all([
      menus.find({}).sort({ _id: -1 }).limit(200).toArray(),
      orders.find({}).sort({ createdAt: -1 }).limit(200).toArray(),
      menus.countDocuments(),
      orders.countDocuments(),
    ]);

    res.json({
      collections: {
        menu: {
          total: menuCount,
          rows: menuData.map(
            ({ _id, name, price, category, stock, isAvailable }) => ({
              _id,
              name,
              price,
              category,
              stock: stock ?? null,
              isAvailable,
            })
          ),
        },
        orders: {
          total: orderCount,
          rows: orderData.map((o) => clean(o)),
        },
      },
    });
  })
);

// ==========================================
// PENANGANAN ERROR
// ==========================================

app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err.status || 503).json({
    error: "Main Service tidak dapat memproses permintaan",
  });
});

// ==========================================
// MENJALANKAN MAIN SERVICE
// ==========================================

(async () => {
  await client.connect();

  await orders.createIndex({ orderStatus: 1, createdAt: 1, _id: 1 });
  await orders.createIndex({ orderStatus: 1, paymentStatus: 1, completedAt: -1 });

  await recoverReservations();

  app.listen(CONFIG.port, "0.0.0.0", () => {
    console.log("================================");
    console.log("MAIN SERVICE KANTIN SEBLAK V3.4");
    console.log("Server running on port " + CONFIG.port);
    console.log("FIFO visible limit: " + CONFIG.fifoVisibleLimit);
    console.log("Database reconciliation active");
    console.log("================================");
  });
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
