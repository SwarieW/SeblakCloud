const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const { identity, admin, guard, hash } = require("../shared/security");

const app = express();

const client = new MongoClient(process.env.MONGO_URI, {
  serverSelectionTimeoutMS: 3000,
});

const db = client.db(process.env.MONGO_DB || "canteen_db");

const menus = db.collection(process.env.MENU_COLLECTION || "menuitems");

const orders = db.collection(process.env.ORDER_COLLECTION || "orders");

const api = "/api/canteen";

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

const validStock = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 1000000;

const validMenu = (b) =>
  validStock(b.stock) &&
  typeof b.name === "string" &&
  b.name.trim() &&
  b.name.length <= 100 &&
  positive(b.price) &&
  b.price <= 10000000 &&
  ["Food", "Beverage"].includes(b.category);

const clean = (o) => {
  if (!o) return o;

  const {
    accessHash,
    ownerId,
    rawQrisPayload,
    stockTracked,
    stockReleasePending,
    ...rest
  } = o;

  return {
    ...rest,
    paymentMode:
      rawQrisPayload === "CASH-MANUAL"
        ? "CASH"
        : rawQrisPayload === "QRIS-STATIC-MANUAL"
          ? "QRIS"
          : rawQrisPayload === "DEMO-NOT-A-PAYMENT"
            ? "DEMO"
            : "LEGACY",
  };
};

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
    });
  }),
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
  }),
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
      return res.status(400).json({
        error: "Data menu tidak valid",
      });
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
      item: {
        ...item,
        _id: result.insertedId,
      },
    });
  }),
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
      return res.status(400).json({
        error: "Data menu atau stok tidak valid",
      });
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
      },
    );

    if (!result.matchedCount) {
      return res.status(409).json({
        error:
          "Stok berubah atau menu tidak tersedia. Muat ulang sebelum menyimpan.",
      });
    }

    res.json({ ok: true });
  }),
);

// ==========================================
// HAPUS MENU
// ==========================================

app.delete(
  api + "/menu/:id",
  admin,
  wrap(async (req, res) => {
    const id = oid(req.params.id);

    if (!id) {
      return res.status(400).json({
        error: "ID salah",
      });
    }

    const result = await menus.updateOne(
      { _id: id },
      {
        $set: {
          isAvailable: false,
          updatedAt: new Date(),
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        error: "Menu tidak ditemukan",
      });
    }

    res.json({ ok: true });
  }),
);

// ==========================================
// MENGEMBALIKAN STOK PESANAN BATAL
// ==========================================

async function releaseStock(order) {
  if (!order.stockTracked) return;

  const marker = "stockHolds." + String(order._id);

  for (const item of order.items) {
    await menus.updateOne(
      {
        _id: item.menuItemId,
        [marker]: item.quantity,
      },
      {
        $inc: {
          stock: item.quantity,
        },
        $unset: {
          [marker]: "",
        },
        $set: {
          updatedAt: new Date(),
        },
      },
    );
  }

  await orders.updateOne(
    {
      _id: order._id,
      orderStatus: "CANCELLED",
    },
    {
      $set: {
        stockReleasePending: false,
      },
    },
  );
}

// ==========================================
// PEMULIHAN STOK
// ==========================================

async function abortDraft(id) {
  await orders.updateOne(
    {
      _id: id,
      orderStatus: "STOCK_PENDING",
    },
    {
      $set: {
        orderStatus: "CANCELLED",
        stockReleasePending: true,
        updatedAt: new Date(),
      },
    },
  );

  const order = await orders.findOne({
    _id: id,
    orderStatus: "CANCELLED",
    stockReleasePending: true,
  });

  if (order) {
    await releaseStock(order);
  }
}

async function recoverReservations() {
  for await (const order of orders.find({
    orderStatus: "STOCK_PENDING",
  })) {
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
      return res.status(400).json({
        error: "Pesanan tidak valid",
      });
    }

    const requested = new Map();

    for (const item of b.items) {
      const id = oid(item?.menuItemId);

      if (!id || !positive(item.quantity) || item.quantity > 99) {
        return res.status(400).json({
          error: "Jumlah item tidak valid",
        });
      }

      const key = String(id);
      const quantity = (requested.get(key) || 0) + item.quantity;

      if (quantity > 99) {
        return res.status(400).json({
          error: "Maksimal 99 per item",
        });
      }

      requested.set(key, quantity);
    }

    const items = [];
    let totalAmount = 0;

    for (const [key, quantity] of requested) {
      const id = oid(key);

      const menu = await menus.findOne({
        _id: id,
        isAvailable: true,
      });

      if (!menu || !positive(menu.price)) {
        return res.status(409).json({
          error: "Menu tidak tersedia",
        });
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
        quantity: quantity,
      });

      totalAmount += menu.price * quantity;
    }

    if (!positive(totalAmount) || totalAmount !== b.totalAmount) {
      return res.status(409).json({
        error: "Harga menu berubah. Muat ulang menu.",
      });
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
            $inc: {
              stock: -item.quantity,
            },
            $set: {
              [marker]: item.quantity,
              updatedAt: new Date(),
            },
          },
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
        {
          _id: id,
          orderStatus: "STOCK_PENDING",
        },
        {
          $set: {
            orderStatus: "QUEUED",
            updatedAt: new Date(),
          },
        },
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

    res.status(201).json({
      order: clean({
        ...order,
        orderStatus: "QUEUED",
      }),
      accessKey: access,
    });
  }),
);

// ==========================================
// HAK AKSES PESANAN
// ==========================================

function accessFilter(req) {
  const user = identity(req);
  const key = req.get("x-order-key");

  const or = [];

  if (user?.sub) {
    or.push({
      ownerId: user.sub,
    });
  }

  if (typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) {
    or.push({
      accessHash: hash(key),
    });
  }

  if (user?.role === "admin") {
    return {};
  }

  return or.length ? { $or: or } : { _id: null };
}

// ==========================================
// ANTREAN DAPUR FIFO
// ==========================================

app.get(
  api + "/orders/fifo",
  admin,
  wrap(async (req, res) => {
    const queue = await orders
      .find({
        orderStatus: {
          $in: ["QUEUED", "COOKING"],
        },
      })
      .sort({
        createdAt: 1,
        _id: 1,
      })
      .limit(500)
      .toArray();

    res.json(queue.map(clean));
  }),
);

// ==========================================
// RIWAYAT TRANSAKSI
// ==========================================

app.get(
  api + "/orders/completed",
  admin,
  wrap(async (req, res) => {
    const history = await orders
      .find({
        orderStatus: "COMPLETED",
      })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();

    res.json(history.map(clean));
  }),
);

app.get(
  api + "/orders/history",
  admin,
  wrap(async (req, res) => {
    const history = await orders.find({orderStatus: {$in: ["COMPLETED", "CANCELLED"]}})
      .sort({updatedAt: -1, _id: -1}).limit(500).toArray();
    res.json(history.map(clean));
  }),
);

app.get(
  api + "/orders/mine",
  wrap(async (req, res) => {
    const user = identity(req);

    if (!user) {
      return res.status(401).json({
        error: "Silakan login",
      });
    }

    const data = await orders
      .find({
        ownerId: user.sub,
      })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();

    res.json(data.map(clean));
  }),
);

// ==========================================
// STATUS PESANAN PELANGGAN
// ==========================================

app.get(
  api + "/orders/:id",
  wrap(async (req, res) => {
    const id = oid(req.params.id);

    if (!id) {
      return res.status(404).json({
        error: "Pesanan tidak ditemukan",
      });
    }

    const order = await orders.findOne({
      $and: [{ _id: id }, accessFilter(req)],
    });

    if (!order) {
      return res.status(404).json({
        error: "Pesanan tidak ditemukan atau akses tidak tersedia",
      });
    }

    res.json(clean(order));
  }),
);

// ==========================================
// MEMBATALKAN PESANAN
// ==========================================

app.post(
  api + "/orders/:id/cancel",
  wrap(async (req, res) => {
    const id = oid(req.params.id);

    if (!id) {
      return res.status(400).json({
        error: "ID salah",
      });
    }

    const order = await orders.findOneAndUpdate(
      {
        $and: [
          {
            _id: id,
            orderStatus: "QUEUED",
            paymentStatus: "UNPAID",
          },
          accessFilter(req),
        ],
      },
      {
        $set: {
          orderStatus: "CANCELLED",
          stockReleasePending: true,
          updatedAt: new Date(),
        },
      },
      {
        returnDocument: "after",
      },
    );

    const cancelled =
      order ||
      (await orders.findOne({
        $and: [
          {
            _id: id,
            orderStatus: "CANCELLED",
            paymentStatus: "UNPAID",
          },
          accessFilter(req),
        ],
      }));

    if (!cancelled) {
      return res.status(409).json({
        error:
          "Pesanan tidak dapat dibatalkan. Hubungi kasir jika sudah membayar.",
      });
    }

    if (cancelled.stockReleasePending) {
      if (cancelled.stockTracked) {
        await releaseStock(cancelled);
      } else {
        await orders.updateOne(
          { _id: id },
          {
            $set: {
              stockReleasePending: false,
            },
          },
        );
      }
    }

    res.json({ ok: true });
  }),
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

    if (!id) {
      return res.status(400).json({
        error: "ID salah",
      });
    }

    let filter = {
      _id: id,
    };

    let set = {
      updatedAt: new Date(),
    };

    if (paymentStatus === "PAID" && !orderStatus) {
      Object.assign(filter, {
        orderStatus: "QUEUED",
        paymentStatus: "UNPAID",
        rawQrisPayload: {
          $in: ["CASH-MANUAL", "QRIS-STATIC-MANUAL"],
        },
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

      if (orderStatus === "COMPLETED") {
        set.completedAt = new Date();
      }
    } else {
      return res.status(400).json({
        error: "Perubahan status tidak valid",
      });
    }

    const result = await orders.updateOne(filter, { $set: set });

    if (!result.modifiedCount) {
      return res.status(409).json({
        error: "Status sudah berubah atau pembayaran belum dikonfirmasi",
      });
    }

    if (paymentStatus === "PAID") {
      try {
        const order = await orders.findOne({
          _id: id,
        });

        if (order?.stockTracked) {
          for (const item of order.items) {
            await menus.updateOne(
              { _id: item.menuItemId },
              {
                $unset: {
                  ["stockHolds." + String(id)]: "",
                },
              },
            );
          }
        }
      } catch (error) {
        console.error("Stock marker cleanup:", error.message);
      }
    }

    res.json({ ok: true });
  }),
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
    shifted.getUTCDate(),
  );

  let start = midnight;
  let end = midnight + DAY;
  let step = HOUR;
  let format = "%Y-%m-%d %H:00";

  // Laporan mingguan

  if (period === "week") {
    start = midnight - ((shifted.getUTCDay() + 6) % 7) * DAY;

    end = start + 7 * DAY;
    step = DAY;
    format = "%Y-%m-%d";
  }

  // Laporan bulanan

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

    bins.push({
      key,
      label,
      revenue: 0,
      count: 0,
      units: 0,
    });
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
      return res.status(400).json({
        error: "Periode tidak valid",
      });
    }

    const p = reportPeriod(period);

    const rows = await orders
      .aggregate([
        {
          $match: {
            orderStatus: "COMPLETED",
            paymentStatus: "PAID",
            rawQrisPayload: {
              $ne: "DEMO-NOT-A-PAYMENT",
            },
          },
        },
        {
          $set: {
            reportDate: {
              $convert: {
                input: {
                  $ifNull: [
                    "$completedAt",
                    {
                      $ifNull: ["$updatedAt", "$createdAt"],
                    },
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
            reportDate: {
              $gte: p.start,
              $lt: p.end,
            },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: p.format,
                date: "$reportDate",
                timezone: "Asia/Jakarta",
              },
            },

            revenue: {
              $sum: "$totalAmount",
            },

            count: {
              $sum: 1,
            },

            units: {
              $sum: {
                $sum: "$items.quantity",
              },
            },
          },
        },
      ])
      .toArray();

    const map = new Map(rows.map((row) => [row._id, row]));

    const bins = p.bins.map((bin) => {
      const row = map.get(bin.key);

      return row
        ? {
            ...bin,
            revenue: row.revenue,
            count: row.count,
            units: row.units,
          }
        : bin;
    });

    const totals = bins.reduce(
      (total, bin) => ({
        revenue: total.revenue + bin.revenue,
        count: total.count + bin.count,
        units: total.units + bin.units,
      }),
      {
        revenue: 0,
        count: 0,
        units: 0,
      },
    );

    res.json({
      period,
      timezone: "Asia/Jakarta",
      start: p.start,
      end: p.end,
      bins,
      totals,
    });
  }),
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

          rows: menuData.map(({ _id, name, price, category, isAvailable }) => ({
            _id,
            name,
            price,
            category,
            isAvailable,
          })),
        },

        orders: {
          total: orderCount,
          rows: orderData.map(clean),
        },
      },
    });
  }),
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

  await orders.createIndex({
    orderStatus: 1,
    createdAt: 1,
  });

  await orders.createIndex({
    ownerId: 1,
    createdAt: -1,
  });

  await recoverReservations();

  app.listen(4001, "0.0.0.0", () => {
    console.log("================================");
    console.log("MAIN SERVICE KANTIN SEBLAK");
    console.log("Server running on port 4001");
    console.log("MongoDB connected");
    console.log("Stock management active");
    console.log("Sales report active");
    console.log("================================");
  });
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
