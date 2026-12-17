// main file for Express server and API endpoints

require('dotenv').config();

const express = require('express');
const sql = require('mssql');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.set('trust proxy', true);
app.use((req, res, next) => {
  const start = Date.now();

  res.on('finish', () => {
    const elapsedMs = Date.now() - start;

    writeLog('api.log', 'REQUEST', {
      method: req.method,
      url: req.originalUrl,
      statusCode: res.statusCode,
      elapsedMs,
      ip: req.ip,
      userAgent: req.get('user-agent') || null
    });
  });

  next();
});

const port = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';

const fs = require('fs');
const path = require('path');
const SAGE_IMPORT_USER_ID = process.env.SAGE_IMPORT_USER_ID || 'fyang';

const config = {
  server: process.env.DB_SERVER,
  database: process.env.DB_DATABASE,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  options: {
    encrypt: false,
    trustServerCertificate: true
  }
};
const crypto = require('crypto');

const SAGE_DIM_TRAN_TYPE_ID = process.env.SAGE_DIM_TRAN_TYPE_ID || 'IN';
const SAGE_DIM_PO_MATCH_STATUS = Number(process.env.SAGE_DIM_PO_MATCH_STATUS || 2);
const ENABLE_DIM_TEST_ENDPOINT = process.env.ENABLE_DIM_TEST_ENDPOINT === 'true';
const SAGE_IMPORT_MAX_ATTEMPTS = Math.max(
    1,
    Number(process.env.SAGE_IMPORT_MAX_ATTEMPTS || 8)
);

const SAGE_IMPORT_RETRY_DELAY_MS = Math.max(
    0,
    Number(process.env.SAGE_IMPORT_RETRY_DELAY_MS || 15000)
);

let pool;

const nodemailer = require('nodemailer');

function createMailTransporter() {
  if (!process.env.SMTP_HOST) {
    throw new Error('SMTP_HOST is not configured');
  }

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 25),
    secure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
    tls: {
      // Common for internal relays. Remove this if IT requires strict cert validation.
      rejectUnauthorized: false
    }
  });
}

async function sendEmail({ to, cc, subject, text }) {
  const transporter = createMailTransporter();

  return transporter.sendMail({
    from: process.env.AP_IMPORT_FAILURE_EMAIL_FROM,
    to: process.env.AP_IMPORT_FAILURE_EMAIL_TO,
    cc: process.env.AP_IMPORT_FAILURE_EMAIL_CC,

    subject,
    text
  });
}

console.log({
  server: config.server,
  database: config.database,
  user: config.user,
  port: config.port,
  passwordLength: config.password?.length
});

const logDir = path.join(__dirname, 'logs');

if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

function writeLog(fileName, message, data = null) {
  const timestamp = new Date().toISOString();
  const logPath = path.join(logDir, fileName);

  let line = `[${timestamp}] ${message}`;

  if (data !== null && data !== undefined) {
    line += ` ${JSON.stringify(data)}`;
  }

  line += '\n';

  fs.appendFile(logPath, line, err => {
    if (err) {
      console.error('Failed to write log:', err);
    }
  });
}

writeLog('quadient-invoice.log', 'SAGE_IMPORT_RETRY_CONFIG', {
    nodeEnv: process.env.NODE_ENV || null,
    maxAttempts: SAGE_IMPORT_MAX_ATTEMPTS,
    retryDelayMs: SAGE_IMPORT_RETRY_DELAY_MS,
    simulatedMinus20Attempts: process.env.SAGE_IMPORT_SIMULATE_MINUS20_ATTEMPTS || null
});

async function resolveSageVendor({
  companyId,
  vendorId,
  vendorKey
}) {
  const normalizedVendorId =
    decodeHtmlEntities(vendorId || '').trim();

  const request = pool.request();

  request.input('CompanyID', sql.VarChar(3), companyId);
  request.input('VendorID', sql.VarChar(12), normalizedVendorId);

  if (vendorKey !== null && vendorKey !== undefined) {
    request.input('VendKey', sql.Int, vendorKey);
  }

  const result = await request.query(`
    SELECT TOP (1)
        VendKey,
        CompanyID,
        LTRIM(RTRIM(VendID)) AS VendID,
        VendName
    FROM dbo.tapVendor
    WHERE CompanyID = @CompanyID
      AND Status = 1
      AND (
            ${vendorKey !== null && vendorKey !== undefined
                ? 'VendKey = @VendKey OR'
                : ''}
            LTRIM(RTRIM(VendID)) = @VendorID
          )
    ORDER BY VendKey;
  `);

  if (result.recordset.length === 0) {
    throw new Error(
      `Vendor ${normalizedVendorId || '(blank)'} / ` +
      `VendKey ${vendorKey ?? '(blank)'} is not valid for company ${companyId}.`
    );
  }

  return result.recordset[0];
}

async function processNativeThreeWayInvoice({ invoice }) {
  const stagingId = invoice.QuadientInvoiceStagingID;
  const invoiceNumber = invoice.InvoiceNumber;
  const companyId = String(invoice.CompanyID || '').trim();
  const vendorId = String(invoice.VendorID || '').trim();
  const vendKey = invoice.VendKey;

  const sageUserId = String(
    process.env.SAGE_IMPORT_USER_ID || 'fyang'
  ).trim();

  if (!pool) {
    throw new Error('SQL connection pool is not initialized.');
  }

  writeLog('quadient-invoice.log', 'NATIVE_THREE_WAY_STARTED', {
    stagingId,
    invoiceNumber,
    companyId,
    vendorId,
    vendKey,
    sageUserId
  });

  try {
    const request = pool.request();

    request.input('StagingID', sql.Int, stagingId);
    request.input('UserID', sql.VarChar(30), sageUserId);

    const nativeThreeWayProcedure =
      process.env.QUADIENT_NATIVE_3WAY_PROC ||
      'dbo.spQuadient_CreateNative3WayROI';

    if (![
      'dbo.spQuadient_CreateNative3WayROI',
      'dbo.spQuadient_CreateNative3WayROI_v4',
      'dbo.spQuadient_CreateNative3WayROI_v6'
    ].includes(nativeThreeWayProcedure)) {
      throw new Error('Unapproved native three-way procedure selection');
    }

    writeLog('quadient-invoice.log', 'NATIVE_THREE_WAY_PROCEDURE_SELECTED', {
      stagingId,
      invoiceNumber,
      companyId,
      procedure: nativeThreeWayProcedure
    });
    
    const result = await request.execute(nativeThreeWayProcedure);

    /*
      The stored procedure currently returns a number of diagnostic
      result sets. Find the final proof result set rather than assuming
      a fixed recordset number.
    */
    let finalResult = null;

    for (const recordset of [...(result.recordsets || [])].reverse()) {
      if (
        recordset &&
        recordset.length > 0 &&
        Object.prototype.hasOwnProperty.call(
          recordset[0],
          'TestBatchKey'
        ) &&
        Object.prototype.hasOwnProperty.call(
          recordset[0],
          'TestVoucherKey'
        )
      ) {
        finalResult = recordset[0];
        break;
      }
    }

    if (!finalResult) {
      throw new Error(
        'Native 3-way procedure completed without returning its final proof result.'
      );
    }

    const batchKey = finalResult.TestBatchKey;
    const voucherKey = finalResult.TestVoucherKey;

    writeLog('quadient-invoice.log', 'NATIVE_THREE_WAY_COMPLETED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      vendKey,
      sageUserId,
      batchKey,
      voucherKey,
      pendingVoucherCheck: finalResult.PendingVoucherCheck,
      poBatchCheck: finalResult.POBatchCheck,
      notPostedCheck: finalResult.NotPostedCheck
    });

    return {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      vendKey,
      sageUserId,
      batchKey,
      voucherKey,
      processingStatus: 'three_way_completed'
    };

  } catch (err) {
    writeLog('quadient-invoice.log', 'NATIVE_THREE_WAY_FAILED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      vendKey,
      sageUserId,
      errorNumber: err.number || null,
      errorCode: err.code || null,
      message: err.message
    });

    throw err;
  }
}


function validateQuadientInvoice(payload) {
  const errors = [];

  if (!payload || typeof payload !== 'object') {
    return ['Payload must be a JSON object'];
  }

  const invoiceType = normalizeInvoiceType(payload.invoiceType || 'PO_MATCHED');
  const validInvoiceTypes = ['PO_MATCHED', 'TWO_WAY'];

  if (!validInvoiceTypes.includes(invoiceType)) {
    errors.push(`invoiceType must be one of: ${validInvoiceTypes.join(', ')}`);
  }

  if (!payload.invoiceNumber) {
    errors.push('invoiceNumber is required');
  }

  if (payload.vendorKey == null && !payload.vendorId) {
    errors.push('Either vendorKey or vendorId is required');
  }

  if (!payload.invoiceDate) {
    errors.push('invoiceDate is required');
  }

  if (payload.exportDate && Number.isNaN(Date.parse(payload.exportDate))) {
    errors.push('exportDate must be a valid date in YYYY-MM-DD format');
  }

  if (!payload.dueDate) {
    errors.push('dueDate is required');
  }

  if (payload.totalAmount == null) {
    errors.push('totalAmount is required');
  }

  if (!Array.isArray(payload.lines) || payload.lines.length === 0) {
    errors.push('lines must be a non-empty array');
  }

  if (Array.isArray(payload.lines)) {
    payload.lines.forEach((line, index) => {
      const lineType = normalizeInvoiceLineType(line);
      const validLineTypes = ['PO_MATCHED', 'ADDITIONAL_CHARGE'];

      if (!validLineTypes.includes(lineType)) {
        errors.push(`lines[${index}].lineType must be one of: ${validLineTypes.join(', ')}`);
      }

      if (line.lineAmount == null) {
        errors.push(`lines[${index}].lineAmount is required`);
      }

      if (line.glAccountKey == null) {
        errors.push(`lines[${index}].glAccountKey is required`);
      }

      if (invoiceType === 'PO_MATCHED') {
        if (lineType === 'PO_MATCHED') {
          if (line.quantity == null) {
            errors.push(`lines[${index}].quantity is required for PO_MATCHED invoice lines`);
          }

          if (line.unitCost == null) {
            errors.push(`lines[${index}].unitCost is required for PO_MATCHED invoice lines`);
          }

          if (line.rcvrLineKey == null) {
            errors.push(`lines[${index}].rcvrLineKey is required for PO_MATCHED invoice lines`);
          }

          if (line.poLineKey == null) {
            errors.push(`lines[${index}].poLineKey is required for PO_MATCHED invoice lines`);
          }
        }

        if (lineType === 'ADDITIONAL_CHARGE' && !String(line.description ?? '').trim()) {
          errors.push(
            `lines[${index}].description is mandatory for ADDITIONAL_CHARGE ` +
            `(invoice line ${line.lineNumber ?? index + 1}); ` +
            `invoice memo/fallback descriptions are not accepted.`
          );
        }
      }

      if (lineType === 'ADDITIONAL_CHARGE' &&
          invoiceType !== 'PO_MATCHED' &&
          !String(line.description ?? '').trim()) {
        errors.push(
          `lines[${index}].description is mandatory for ADDITIONAL_CHARGE ` +
          `(invoice line ${line.lineNumber ?? index + 1}); ` +
          `invoice memo/fallback descriptions are not accepted.`
        );
      }
    });
  }

  const lineTotal = Array.isArray(payload.lines)
    ? payload.lines.reduce((sum, line) => sum + Number(line.lineAmount || 0), 0)
    : 0;

  const totalAmount = Number(payload.totalAmount || 0);

  if (
    invoiceType === 'TWO_WAY' &&
    Array.isArray(payload.lines) &&
    Math.abs(lineTotal - totalAmount) > 0.01
  ) {
    errors.push(
      `Line total ${lineTotal.toFixed(2)} does not match totalAmount ${totalAmount.toFixed(2)}`
    );
  }

  return errors;
}

async function pushQuadientInvoiceToSageDim({stagingId, invoiceNumber, sessionKeyOverride = null}) {
  writeLog('quadient-invoice.log', 'PUSH_DIM_FUNCTION_ENTERED', {
    args: arguments.length,
    stagingId: stagingId || null,
    invoiceNumber: invoiceNumber || null
  });
  if (!stagingId && !invoiceNumber) {
    const err = new Error('Either stagingId or invoiceNumber is required');
    err.statusCode = 400;
    throw err;
  }

  const sessionKey = sessionKeyOverride || Math.floor(Math.random() * 1000000);
  const tranTypeId = SAGE_DIM_TRAN_TYPE_ID;
  const poMatchedStatus = SAGE_DIM_PO_MATCH_STATUS;

  const transaction = new sql.Transaction(pool);

  await transaction.begin();

  try {
    // Resolve the Quadient staging row first.
    const findRequest = new sql.Request(transaction);

    let findResult;

    if (stagingId) {
      findResult = await findRequest
        .input('stagingId', sql.Int, stagingId)
        .query(`
          SELECT TOP 1
              QuadientInvoiceStagingID,
              InvoiceNumber,
              ProcessingStatus
          FROM dbo.QuadientInvoiceStaging
          WHERE QuadientInvoiceStagingID = @stagingId;
        `);
    } else {
      findResult = await findRequest
        .input('invoiceNumber', sql.NVarChar(50), cleanString(invoiceNumber))
        .query(`
          SELECT TOP 1
              QuadientInvoiceStagingID,
              InvoiceNumber,
              ProcessingStatus
          FROM dbo.QuadientInvoiceStaging
          WHERE InvoiceNumber = @invoiceNumber
          ORDER BY QuadientInvoiceStagingID DESC;
        `);
    }

    if (findResult.recordset.length === 0) {
      const err = new Error('Quadient invoice staging record was not found');
      err.statusCode = 404;
      throw err;
    }

    const invoice = findResult.recordset[0];
    const resolvedStagingId = invoice.QuadientInvoiceStagingID;
    const tranNo = String(invoice.InvoiceNumber || '').substring(0, 15);

    if (!tranNo) {
      const err = new Error('InvoiceNumber is required to create Sage DIM TranNo');
      err.statusCode = 400;
      throw err;
    }

    if (invoice.ProcessingStatus === 'PushedToSageStaging') {
      const err = new Error(`Invoice staging record ${resolvedStagingId} has already been pushed to Sage staging`);
      err.statusCode = 409;
      throw err;
    }

    // Header insert: QuadientInvoiceStaging -> StgPendVoucher
    const headerRequest = new sql.Request(transaction);
    //const vouchNo = `Q${String(stagingId).padStart(9, '0')}`;
    const vouchNo = `Q${String(resolvedStagingId).padStart(9, '0')}`;

    const headerResult = await headerRequest
      .input('stagingId', sql.Int, resolvedStagingId)
      .input('sessionKey', sql.Int, sessionKey)
      .input('tranNo', sql.VarChar(15), tranNo)
      .input('vouchNo', sql.VarChar(10), vouchNo)
      .input('tranTypeId', sql.VarChar(2), tranTypeId)
      .query(`
        INSERT INTO dbo.StgPendVoucher (
            CurrID,
            DueDate,
            InvcRcptDate,
            PostDate,
            PurchAmt,
            TranAmt,
            TranAmtHC,
            TranCmnt,
            TranDate,
            TranNo,
            TranTypeID,
            VendID,
            vouchNo,
            ProcessStatus,
            SessionKey
        )
        OUTPUT INSERTED.RowKey AS pendVoucherRowKey
        SELECT
            LEFT(ISNULL(h.Currency, 'USD'), 3) AS CurrID,
            h.DueDate,

            h.InvoiceDate AS InvcRcptDate,

            COALESCE(
                h.ExportDate,
                CAST(h.CreatedAt AS DATE),
                h.InvoiceDate
            ) AS PostDate,

            CAST(ROUND(h.TotalAmount, 2) AS DECIMAL(15, 2)) AS PurchAmt,
            CAST(ROUND(h.TotalAmount, 2) AS DECIMAL(15, 2)) AS TranAmt,
            CAST(ROUND(h.TotalAmount, 2) AS DECIMAL(15, 2)) AS TranAmtHC,
            LEFT(ISNULL(h.Memo, ''), 50) AS TranCmnt,
            h.InvoiceDate AS TranDate,
            @tranNo AS TranNo,
            @tranTypeId AS TranTypeID,
            LEFT(
                COALESCE(
                    NULLIF(LTRIM(RTRIM(v.VendID)), ''),
                    LTRIM(RTRIM(h.VendorID))
                ),
                12
            ) AS VendID,
            @vouchNo AS VouchNo,
            0 AS ProcessStatus,
            @sessionKey AS SessionKey
        FROM dbo.QuadientInvoiceStaging h
        LEFT JOIN dbo.tapVendor v
          ON v.VendKey = h.VendKey
        AND v.CompanyID = h.CompanyID
        AND v.Status = 1
        WHERE h.QuadientInvoiceStagingID = @stagingId;
      `);

    if (headerResult.recordset.length === 0) {
      const err = new Error('Failed to insert Sage DIM voucher header');
      err.statusCode = 500;
      throw err;
    }

    const pendVoucherRowKey = headerResult.recordset[0].pendVoucherRowKey;

    // Detail insert: QuadientInvoiceLineStaging -> StgVoucherDetl
    const lineRequest = new sql.Request(transaction);

    const lineResult = await lineRequest
      .input('stagingId', sql.Int, resolvedStagingId)
      .input('sessionKey', sql.Int, sessionKey)
      .input('tranNo', sql.VarChar(15), tranNo)
      .input('tranTypeId', sql.VarChar(2), tranTypeId)
      .input('poMatchedStatus', sql.Int, SAGE_DIM_PO_MATCH_STATUS)
      .query(`
        INSERT INTO dbo.StgVoucherDetl (
            Description,
            ExtAmt,
            ExtCmnt,
            GLAcctNo,
            ItemID,
            MatchStatus,
            PONo,
            POLineNo,
            Quantity,
            SeqNo,
            TargetCompanyID,
            TranNo,
            TranTypeID,
            UnitCost,
            UnitMeasID,
            ProcessStatus,
            STaxSchdID,
            STaxClassID,
            SessionKey
        )
        OUTPUT INSERTED.RowKey AS voucherDetailRowKey
        SELECT
            LEFT(ISNULL(l.Description, ''), 40) AS Description,

            CAST(
                ROUND(
                    ISNULL(l.LineAmount, ISNULL(l.UnitCost, 0) * ISNULL(NULLIF(l.Quantity, 0), 1)),
                    2
                ) AS DECIMAL(15, 2)
            ) AS ExtAmt,

            LEFT(ISNULL(l.Description, ''), 255) AS ExtCmnt,

            LEFT(
                REPLACE(
                    COALESCE(l.GLAccountNumber, gl.GLAcctNo),
                    '-',
                    ''
                ),
                100
            ) AS GLAcctNo,

            LEFT(l.ItemID, 30) AS ItemID,

            CASE
                WHEN l.LineType = 'PO_MATCHED' THEN @poMatchedStatus
                ELSE 1
            END AS MatchStatus,

            LEFT(l.PONumber, 10) AS PONo,
            l.POLineNumber AS POLineNo,

            CAST(
                ROUND(
                    CASE
                        WHEN l.LineAmount < 0
                            AND (l.Quantity IS NULL OR l.Quantity = 0)
                        THEN -1

                        WHEN l.Quantity IS NULL OR l.Quantity = 0
                        THEN 1

                        ELSE l.Quantity
                    END,
                    8
                ) AS DECIMAL(16, 8)
            ) AS Quantity,

            ISNULL(l.LineNumber, 1) AS SeqNo,

            LEFT(h.CompanyID, 3) AS TargetCompanyID,
            @tranNo AS TranNo,
            @tranTypeId AS TranTypeID,

            CAST(
                ROUND(
                    CASE
                        -- Preserve the existing PO-matched calculation
                        WHEN l.LineType = 'PO_MATCHED'
                            AND l.LineAmount IS NOT NULL
                            AND l.Quantity IS NOT NULL
                            AND l.Quantity <> 0
                        THEN
                            ABS(
                                CAST(l.LineAmount AS DECIMAL(19,8)) /
                                NULLIF(CAST(l.Quantity AS DECIMAL(19,8)), 0)
                            )

                        -- TWO_WAY: reconcile ordinary positive-quantity lines
                        -- to the vendor's actual extended amount
                        WHEN h.InvoiceType = 'TWO_WAY'
                            AND l.Quantity > 0
                            AND l.LineAmount >= 0
                            AND ROUND(
                                ABS(ISNULL(l.UnitCost, 0)) * l.Quantity, 2
                            ) <> ROUND(l.LineAmount, 2)
                        THEN
                            CAST(l.LineAmount AS DECIMAL(19,8)) /
                            NULLIF(CAST(l.Quantity AS DECIMAL(19,8)), 0)

                        -- Preserve existing handling of negative amounts
                        WHEN l.LineAmount < 0
                            AND (l.UnitCost IS NULL OR l.UnitCost = 0)
                        THEN ABS(l.LineAmount)

                        WHEN l.UnitCost IS NULL
                        THEN ABS(l.LineAmount)

                        ELSE ABS(l.UnitCost)
                    END,
                    5
                ) AS DECIMAL(15,5)
            ) AS UnitCost,

            LEFT(l.UnitMeasure, 6) AS UnitMeasID,

            0 AS ProcessStatus,
            '001' AS STaxSchdID,
            'Nontaxable' AS STaxClassID,
            @sessionKey AS SessionKey
        FROM dbo.QuadientInvoiceLineStaging l
        INNER JOIN dbo.QuadientInvoiceStaging h
            ON h.QuadientInvoiceStagingID = l.QuadientInvoiceStagingID
        LEFT JOIN dbo.tglAccount gl
            ON gl.GLAcctKey = l.GLAcctKey
        WHERE h.QuadientInvoiceStagingID = @stagingId;
      `);

    const detailCount = lineResult.recordset.length;

    if (detailCount === 0) {
      const err = new Error('No invoice lines were inserted into Sage DIM staging');
      err.statusCode = 400;
      throw err;
    }

    // Mark your historical staging row as pushed.
    const updateRequest = new sql.Request(transaction);

    await updateRequest
      .input('stagingId', sql.Int, resolvedStagingId)
      .input('sessionKey', sql.Int, sessionKey)
      .input('tranNo', sql.VarChar(15), tranNo)
      .input('tranTypeId', sql.VarChar(2), tranTypeId)
      .input('message', sql.NVarChar(sql.MAX), `Pushed to Sage DIM staging. SessionKey=${sessionKey}; TranNo=${tranNo}; TranTypeID=${tranTypeId}; HeaderRowKey=${pendVoucherRowKey}; DetailRows=${detailCount}`)
      .query(`
        UPDATE dbo.QuadientInvoiceStaging
        SET
            ProcessingStatus = 'PushedToSageStaging',
            ProcessingMessage = @message,
            ProcessedAt = GETDATE()
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    await transaction.commit();

    return {
      stagingId: resolvedStagingId,
      invoiceNumber: invoice.InvoiceNumber,
      tranNo,
      tranTypeId,
      sessionKey,
      pendVoucherRowKey,
      detailCount,
      processingStatus: 'PushedToSageStaging'
    };

  } catch (err) {
    try {
      await transaction.rollback();
    } catch (rollbackErr) {
      console.error('Sage DIM push rollback failed:', rollbackErr);
    }

    throw err;
  }
}

// async function createSageMigrationSession(pool, { companyId, userId = 'admin' }) {
//   const setupStepKey = 2200900;

//   const result = await pool.request()
//     .input('companyId', sql.VarChar(3), companyId)
//     .input('setupStepKey', sql.Int, setupStepKey)
//     .input('userId', sql.VarChar(5), userId)
//     .query(`
//       DECLARE @SessionKey INT;

//       SELECT TOP 1 @SessionKey = MigrateSessionKey
//       FROM dbo.tsmMigrateSession
//       WHERE CompanyID = @companyId
//         AND LastCompProcessTime IS NOT NULL
//         AND SetupStepKey = @setupStepKey
//         AND UserID = @userId
//       ORDER BY MigrateSessionKey DESC;

//       IF @SessionKey IS NULL
//       BEGIN
//           EXEC dbo.spGetNextSurrogateKey 'tsmMigrateSession', @SessionKey OUTPUT;

//           INSERT INTO dbo.tsmMigrateSession
//           (
//               MigrateSessionKey,
//               CompanyID,
//               LastCompProcessMode,
//               LastCompProcessNo,
//               LastCompProcessTime,
//               SetupStepKey,
//               StartTime,
//               UserID
//           )
//           VALUES
//           (
//               @SessionKey,
//               @companyId,
//               1,
//               0,
//               NULL,
//               @setupStepKey,
//               GETDATE(),
//               @userId
//           );
//       END
//       ELSE
//       BEGIN
//           UPDATE dbo.tsmMigrateSession
//           SET LastCompProcessMode = 1,
//               LastCompProcessNo = 0,
//               LastCompProcessTime = NULL,
//               StartTime = GETDATE()
//           WHERE MigrateSessionKey = @SessionKey
//             AND UserID = @userId;
//       END;

//       DELETE FROM dbo.tsmMigrateStepParamValue
//       WHERE MigrateSessionKey = @SessionKey;

//       SELECT @SessionKey AS SessionKey;
//     `);

//   return result.recordset[0].SessionKey;
// }

// async function runSagePendingApSessionImport(pool, { companyId, sessionKey }) {
//   const request = pool.request();

//   request.input('CompanyID', sql.VarChar(3), companyId);
//   request.input('SessionKey', sql.Int, sessionKey);
//   request.input('UserID', sql.VarChar(5), 'admin');
//   request.output('ResultCode', sql.Int);
//   request.output('ResultMessage', sql.VarChar(4000));

//   const result = await request.execute('dbo.spQuadient_RunPendingAPVoucherSessionImport');

//   return {
//     sessionKey,
//     resultCode: result.output.ResultCode,
//     resultMessage: result.output.ResultMessage
//   };
// }

let batchImportRunning = false;

async function validateThreeWayInvoice({ stagingId, voucherKey = null }) {
  const request = pool.request();

  request.input('QuadientInvoiceStagingID', sql.Int, stagingId);
  request.input('VoucherKey', sql.Int, voucherKey);
  request.output('ResultCode', sql.Int);
  request.output('ResultMessage', sql.VarChar(4000));

  const result = await request.execute('dbo.spQuadient_Validate3WayVoucher_MultiLine_vNext');

  return {
    stagingId,
    voucherKey,
    resultCode: result.output.ResultCode,
    resultMessage: result.output.ResultMessage,
    recordsets: result.recordsets
  };
}

async function postProcessThreeWayVoucher({ stagingId, voucherKey }) {
  const request = pool.request();

  request.input('QuadientInvoiceStagingID', sql.Int, stagingId);
  request.input('VoucherKey', sql.Int, voucherKey);
  request.output('ResultCode', sql.Int);
  request.output('ResultMessage', sql.VarChar(4000));

  const result = await request.execute('dbo.spQuadient_PostProcess3WayVoucher_MultiLine_vNext');

  return {
    stagingId,
    voucherKey,
    resultCode: result.output.ResultCode,
    resultMessage: result.output.ResultMessage,
    recordsets: result.recordsets
  };
}

app.post('/quadient/invoice/test-3way/:stagingId', async (req, res) => {
  if (!ENABLE_DIM_TEST_ENDPOINT) {
    return res.status(404).json({ error: 'Not found' });
  }

  const stagingId = Number(req.params.stagingId);

  if (!Number.isInteger(stagingId) || stagingId <= 0) {
    return res.status(400).json({
      error: 'INVALID_STAGING_ID',
      message: 'stagingId must be a positive integer.'
    });
  }

  try {
    //const pool = await getPool();
    if (!pool) {
      throw new Error('SQL connection pool is not initialized.');
    }

    const invoiceResult = await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .query(`
        SELECT
            QuadientInvoiceStagingID,
            InvoiceNumber,
            InvoiceType,
            CompanyID,
            VendorID,
            VendKey,
            ProcessingStatus,
            SageImportSessionKey,
            ExportDate,
            CreatedAt
        FROM dbo.QuadientInvoiceStaging
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    const invoice = invoiceResult.recordset[0];

    if (!invoice) {
      return res.status(404).json({
        error: 'INVOICE_NOT_FOUND',
        message: `No Quadient staging invoice found for ID ${stagingId}.`
      });
    }

    const invoiceType = normalizeInvoiceType(invoice.InvoiceType);

    if (invoiceType !== 'PO_MATCHED') {
      return res.status(409).json({
        error: 'NOT_PO_MATCHED',
        message: `Invoice ${stagingId} is not PO_MATCHED. InvoiceType=${invoice.InvoiceType}.`,
        invoice
      });
    }

    if (invoice.ProcessingStatus !== 'ReadyForDIM') {
      return res.status(409).json({
        error: 'INVOICE_NOT_READY_FOR_DIM',
        message: `Invoice ${stagingId} is not ReadyForDIM. Current status=${invoice.ProcessingStatus}.`,
        invoice
      });
    }

    const result = await processThreeWayInvoice({ invoice });

    return res.json({
      ...result,
      status: 'three_way_test_completed'
    });
  } catch (err) {
    const statusCode = err.statusCode || 500;

    return res.status(statusCode).json({
      error: err.code || 'THREE_WAY_TEST_FAILED',
      message: err.message,
      ...(err.details || {})
    });
  }
});

async function importReadyQuadientInvoiceBatches({ batchSize = 100 } = {}) {
  writeLog('quadient-invoice.log', 'IMPORT_READY_BATCHES_STARTED', {
    batchSize
  });

  const readyResult = await pool.request()
    .input('batchSize', sql.Int, batchSize)
    .query(`
      SELECT TOP (@batchSize)
          QuadientInvoiceStagingID,
          InvoiceNumber,
          InvoiceType,
          CompanyID,
          VendorID,
          VendKey,
          TotalAmount,
          ProcessingStatus,
          SageImportSessionKey,
          ExportDate,
          CreatedAt
      FROM dbo.QuadientInvoiceStaging
      WHERE ProcessingStatus IN ('ReadyForDIM', 'ThreeWayPending')
      OR (
            ProcessingStatus = 'PushedToSageStaging'
            AND SageImportSessionKey IS NOT NULL
          )
      ORDER BY CompanyID, CreatedAt, QuadientInvoiceStagingID;
    `);

  const readyInvoices = readyResult.recordset;

  if (readyInvoices.length === 0) {
    writeLog('quadient-invoice.log', 'IMPORT_READY_BATCHES_NONE_FOUND', {});
    return {
      totalReady: 0,
      companyBatchCount: 0,
      importedCount: 0,
      failedCount: 0,
      companyResults: []
    };
  }

const companyResults = [];
const threeWayResults = [];

let importedCount = 0;
let failedCount = 0;
let deferredCount = 0;

const twoWayInvoices = readyInvoices.filter(i =>
  normalizeInvoiceType(i.InvoiceType) === 'TWO_WAY'
);

const threeWayInvoices = readyInvoices.filter(i =>
  normalizeInvoiceType(i.InvoiceType) === 'PO_MATCHED'
);

const unsupportedInvoices = readyInvoices.filter(i => {
  const invoiceType = normalizeInvoiceType(i.InvoiceType);
  return invoiceType !== 'TWO_WAY' && invoiceType !== 'PO_MATCHED';
});

for (const invoice of unsupportedInvoices) {
  const message =
    `Unsupported InvoiceType for DIM import. ` +
    `InvoiceType=${invoice.InvoiceType || ''}, ` +
    `NormalizedInvoiceType=${normalizeInvoiceType(invoice.InvoiceType)}.`;

  await markQuadientInvoiceFailed({
    stagingId: invoice.QuadientInvoiceStagingID,
    status: 'DIMStagingFailed',
    message
  });

  failedCount += 1;

  writeLog('quadient-invoice.log', 'IMPORT_READY_UNSUPPORTED_INVOICE_TYPE', {
    stagingId: invoice.QuadientInvoiceStagingID,
    invoiceNumber: invoice.InvoiceNumber,
    companyId: invoice.CompanyID,
    vendorId: invoice.VendorID,
    invoiceType: invoice.InvoiceType,
    message
  });
}

/*
 * 1. Process PO_MATCHED invoices through the 3-way path.
 *    These must never fall through to the regular two-way batch importer.
 */
for (const invoice of threeWayInvoices) {
  const stagingId = invoice.QuadientInvoiceStagingID;
  const invoiceNumber = invoice.InvoiceNumber;
  const companyId = String(invoice.CompanyID || '').trim();
  const vendorId = String(invoice.VendorID || '').trim();

  try {
    const nativeResult = await processNativeThreeWayInvoice({ invoice });

    const message =
      `Native Sage 3-way Receipt of Invoice created successfully. ` +
      `BatchKey=${nativeResult.batchKey}; VoucherKey=${nativeResult.voucherKey}.`;

    await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .input('voucherKey', sql.Int, nativeResult.voucherKey)
      .input('message', sql.NVarChar(sql.MAX), message)
      .query(`
        UPDATE dbo.QuadientInvoiceStaging
        SET
            ProcessingStatus = 'ThreeWayCompleted',
            ProcessingMessage = @message,
            ProcessedAt = GETDATE(),
            SageVoucherKey = @voucherKey
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    writeLog('quadient-invoice.log', 'THREE_WAY_COMPLETED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      invoiceType: invoice.InvoiceType,
      batchKey: nativeResult.batchKey,
      voucherKey: nativeResult.voucherKey,
      message
    });

    threeWayResults.push({
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      status: 'three_way_completed',
      batchKey: nativeResult.batchKey,
      voucherKey: nativeResult.voucherKey,
      message
    });

  } catch (err) {
    const message =
      `Native Sage 3-way processing failed: ${err.message}`;

    await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .input('message', sql.NVarChar(sql.MAX), message)
      .query(`
        UPDATE dbo.QuadientInvoiceStaging
        SET
            ProcessingStatus = 'ThreeWayError',
            ProcessingMessage = @message,
            ProcessedAt = NULL,
            SageVoucherKey = NULL
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    writeLog('quadient-invoice.log', 'THREE_WAY_FAILED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      invoiceType: invoice.InvoiceType,
      errorNumber: err.number || null,
      errorCode: err.code || null,
      message: err.message
    });

    // Native 3-way errors previously only went to the log. Notify AP once
    // per processing attempt, without allowing SMTP trouble to abort the batch.
    await emailAccountingInvoiceImportFailure({
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      invoiceType: 'PO_MATCHED',
      resultCode: err.number ?? err.code ?? 'NATIVE_THREE_WAY_FAILED',
      resultMessage: message,
      error: err
    });

    threeWayResults.push({
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      status: 'three_way_error',
      message
    });
  }
}

/*
 * 2. Process TWO_WAY invoices through the existing company batch path.
 */
const groups = new Map();

for (const invoice of twoWayInvoices) {
  const companyId = String(invoice.CompanyID || '').trim();

  if (!companyId) {
    await markQuadientInvoiceFailed({
      stagingId: invoice.QuadientInvoiceStagingID,
      status: 'DIMStagingFailed',
      message: 'CompanyID is blank; cannot batch import invoice.'
    });

    failedCount += 1;
    continue;
  }

  const exportDate = invoice.ExportDate
    ? new Date(invoice.ExportDate).toISOString().substring(0, 10)
    : new Date(invoice.CreatedAt).toISOString().substring(0, 10);

  const statusKey = invoice.ProcessingStatus === 'PushedToSageStaging'
    ? `PushedToSageStaging|${invoice.SageImportSessionKey}`
    : 'ReadyForDIM';

  const groupKey = `${companyId}|${exportDate}|${statusKey}`;

  if (!groups.has(groupKey)) {
    groups.set(groupKey, {
      companyId,
      exportDate,
      invoices: []
    });
  }

  groups.get(groupKey).invoices.push(invoice);
}

for (const [groupKey, group] of groups.entries()) {
  const companyResult = await importReadyQuadientInvoiceBatchForCompany({
    companyId: group.companyId,
    exportDate: group.exportDate,
    invoices: group.invoices
  });

  importedCount += companyResult.importedCount;
  failedCount += companyResult.failedCount;
  deferredCount += companyResult.deferredCount || 0;

  companyResults.push(companyResult);
}

const result = {
  totalReady: readyInvoices.length,
  twoWayReadyCount: twoWayInvoices.length,
  threeWayReadyCount: threeWayInvoices.length,
  unsupportedInvoiceCount: unsupportedInvoices.length,
  companyBatchCount: companyResults.length,
  importedCount,
  failedCount,
  deferredCount,
  companyResults,
  threeWayResults
};

writeLog('quadient-invoice.log', 'IMPORT_READY_BATCHES_COMPLETED', result);

return result;

  // const groups = new Map();

  // for (const invoice of readyInvoices) {
  //   const companyId = String(invoice.CompanyID || '').trim();

  //   if (!companyId) {
  //     await markQuadientInvoiceFailed({
  //       stagingId: invoice.QuadientInvoiceStagingID,
  //       status: 'DIMStagingFailed',
  //       message: 'CompanyID is blank; cannot batch import invoice.'
  //     });
  //     continue;
  //   }

  //   const exportDate = invoice.ExportDate
  //     ? new Date(invoice.ExportDate).toISOString().substring(0, 10)
  //     : new Date(invoice.CreatedAt).toISOString().substring(0, 10);

  //   const statusKey = invoice.ProcessingStatus === 'PushedToSageStaging'
  //     ? `PushedToSageStaging|${invoice.SageImportSessionKey}`
  //     : 'ReadyForDIM';

  //   const groupKey = `${companyId}|${exportDate}|${statusKey}`;

  //   if (!groups.has(groupKey)) {
  //     groups.set(groupKey, {
  //       companyId,
  //       exportDate,
  //       invoices: []
  //     });
  //   }

  //   groups.get(groupKey).invoices.push(invoice);
  // }

  // const companyResults = [];
  // let importedCount = 0;
  // let failedCount = 0;

  // for (const [groupKey, group] of groups.entries()) {
  //   const companyResult = await importReadyQuadientInvoiceBatchForCompany({
  //     companyId: group.companyId,
  //     exportDate: group.exportDate,
  //     invoices: group.invoices
  //   });

  //   importedCount += companyResult.importedCount;
  //   failedCount += companyResult.failedCount;
  //   deferredCount += companyResult.deferredCount || 0;

  //   companyResults.push(companyResult);
  // }

  // const result = {
  //   totalReady: readyInvoices.length,
  //   companyBatchCount: companyResults.length,
  //   importedCount,
  //   failedCount,
  //   deferredCount,
  //   companyResults
  // };

  // writeLog('quadient-invoice.log', 'IMPORT_READY_BATCHES_COMPLETED', result);

  // return result;
}

async function markQuadientInvoiceThreeWayException({ stagingId, message }) {
  if (!pool) {
    throw new Error('SQL connection pool is not initialized.');
  }

  await pool.request()
    .input('stagingId', sql.Int, stagingId)
    .input('message', sql.NVarChar(sql.MAX), message || '')
    .query(`
      UPDATE dbo.QuadientInvoiceStaging
      SET
          ProcessingStatus = 'ThreeWayException',
          ProcessingMessage = @message,
          ProcessedAt = GETDATE()
      WHERE QuadientInvoiceStagingID = @stagingId;
    `);
}

async function importReadyQuadientInvoiceBatchForCompany({ companyId, exportDate, invoices }) {
  const readyInvoices = invoices.filter(i => i.ProcessingStatus === 'ReadyForDIM');
  const pushedInvoices = invoices.filter(i => i.ProcessingStatus === 'PushedToSageStaging');

  const isResumeBatch = pushedInvoices.length > 0 && readyInvoices.length === 0;
  const isNewBatch = readyInvoices.length > 0 && pushedInvoices.length === 0;

  if (!isResumeBatch && !isNewBatch) {
    throw new Error(
      `Mixed ReadyForDIM and PushedToSageStaging rows were grouped together for company ${companyId}. Split these into separate batches.`
    );
  }
  writeLog('quadient-invoice.log', 'COMPANY_BATCH_STARTED', {
    companyId,
    exportDate,
    invoiceCount: invoices.length,
    stagingIds: invoices.map(i => i.QuadientInvoiceStagingID)
  });

  let sessionKey;

  if (isResumeBatch) {
    const sessionKeys = [...new Set(pushedInvoices.map(i => i.SageImportSessionKey))];

    if (sessionKeys.length !== 1) {
      throw new Error(
        `PushedToSageStaging batch contains multiple SageImportSessionKey values: ${sessionKeys.join(', ')}`
      );
    }

    sessionKey = sessionKeys[0];

    writeLog('quadient-invoice.log', 'RESUMING_PUSHED_TO_SAGE_STAGING_BATCH', {
      companyId,
      sessionKey,
      invoiceCount: invoices.length,
      stagingIds: invoices.map(i => i.QuadientInvoiceStagingID)
    });
  } else {
    sessionKey = await createSageMigrationSession(pool, {
      companyId,
      userId: 'admin'
    });

    writeLog('quadient-invoice.log', 'COMPANY_BATCH_SESSION_CREATED', {
      companyId,
      sessionKey,
      invoiceCount: invoices.length
    });
  }

  let pushedCount = 0;
  let resumedCount = 0;
  let importedCount = 0;
  let failedCount = 0;
  const invoiceResults = [];

  for (const invoice of invoices) {
    const stagingId = invoice.QuadientInvoiceStagingID;
    const tranNo = String(invoice.InvoiceNumber || '').substring(0, 15);
    const vouchNo = `Q${String(stagingId).padStart(9, '0')}`;

    try {
      if (invoice.ProcessingStatus === 'PushedToSageStaging') {
        
        resumedCount++;

        invoiceResults.push({
          stagingId,
          invoiceNumber: invoice.InvoiceNumber,
          tranNo,
          vouchNo,
          pushed: true,
          resumed: true,
          imported: false,
          failed: false
        });

        continue;
      }

      await markQuadientInvoiceRunning({
        stagingId,
        sessionKey,
        message: `Starting Sage batch import. CompanyID=${companyId}; SessionKey=${sessionKey}`
      });

      const dimResult = await pushQuadientInvoiceToSageDim({
        stagingId,
        invoiceNumber: invoice.InvoiceNumber,
        sessionKeyOverride: sessionKey
      });

      pushedCount++;

      invoiceResults.push({
        stagingId,
        invoiceNumber: invoice.InvoiceNumber,
        tranNo: dimResult.tranNo,
        vouchNo,
        pushed: true,
        resumed: false,
        imported: false,
        failed: false
      });

        } catch (err) {
          failedCount++;

          await markQuadientInvoiceFailed({
            stagingId,
            status: 'DIMStagingFailed',
            message: `Failed to push invoice to Sage staging. ${err.message}`,
            sessionKey
          });

          writeLog('quadient-invoice.log', 'COMPANY_BATCH_DIM_PUSH_FAILED', {
            companyId,
            sessionKey,
            stagingId,
            invoiceNumber: invoice.InvoiceNumber,
            message: err.message,
            stack: err.stack
          });

          await emailAccountingInvoiceImportFailure({
            stagingId,
            invoiceNumber: invoice.InvoiceNumber,
            companyId,
            vendorId: invoice.VendorID,
            sessionKey,
            resultCode: -100,
            attemptCount: 1,
            resultMessage: `Failed to push invoice to Sage staging. ${err.message}`,
            migrationLogRows: [],
            error: err
          });

          invoiceResults.push({
            stagingId,
            invoiceNumber: invoice.InvoiceNumber,
            tranNo,
            vouchNo,
            pushed: false,
            resumed: false,
            imported: false,
            failed: true,
            failureMessage: `Failed to push invoice to Sage staging. ${err.message}`
          });
        }
  }
  if (invoiceResults.filter(r => r.pushed).length === 0) {
    return {
      companyId,
      sessionKey,
      invoiceCount: invoices.length,
      pushedCount,
      importedCount,
      failedCount,
      resultCode: -1,
      resultMessage: 'No invoices were pushed to Sage staging for this company batch.',
      invoices: invoiceResults
    };
  }

  function sleep(ms) {
      return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function runSagePendingApSessionImportWithRetry(pool, options = {}) {
      const {
          companyId,
          sessionKey,
          maxAttempts = 8,
          delayMs = 15000
      } = options;

      if (!pool) {
          throw new Error('runSagePendingApSessionImportWithRetry missing SQL pool.');
      }

      if (!companyId || !sessionKey) {
          throw new Error(
              `runSagePendingApSessionImportWithRetry missing required options. companyId=${companyId || ''}; sessionKey=${sessionKey || ''}`
          );
      }

      let lastResult = null;

      const isProduction = process.env.NODE_ENV === 'production';

      const simulatedMinus20Attempts =
          isProduction
              ? 0
              : Number(process.env.SAGE_IMPORT_SIMULATE_MINUS20_ATTEMPTS || 0);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (simulatedMinus20Attempts > 0 && attempt <= simulatedMinus20Attempts) {
              lastResult = {
                  sessionKey,
                  resultCode: -20,
                  resultMessage:
                      `SIMULATED -20 for retry testing. SessionKey=${sessionKey}; Attempt=${attempt}`
              };
          } else {
              lastResult = await runSagePendingApSessionImport(pool, {
                  companyId,
                  sessionKey
              });
          }

          writeLog('quadient-invoice.log', 'SAGE_IMPORT_ATTEMPT_RESULT', {
              companyId,
              sessionKey,
              attempt,
              maxAttempts,
              resultCode: lastResult.resultCode,
              resultMessage: lastResult.resultMessage,
              simulatedMinus20Attempts
          });

          if (lastResult.resultCode !== -20) {
              return {
                  ...lastResult,
                  attemptCount: attempt
              };
          }

          if (attempt < maxAttempts) {
              await sleep(delayMs);
          }
      }

      return {
          ...lastResult,
          attemptCount: maxAttempts
      };
  }

  const sageImportResult = await runSagePendingApSessionImportWithRetry(pool, {
      companyId,
      sessionKey,
      maxAttempts: SAGE_IMPORT_MAX_ATTEMPTS,
      delayMs: SAGE_IMPORT_RETRY_DELAY_MS
  });

  writeLog('quadient-invoice.log', 'COMPANY_BATCH_SAGE_IMPORT_RESULT', {
    companyId,
    sessionKey,
    resultCode: sageImportResult.resultCode,
    resultMessage: sageImportResult.resultMessage
  });

  if (sageImportResult.resultCode === -20) {
    writeLog('quadient-invoice.log', 'COMPANY_BATCH_DEFERRED_SAGE_NOT_CONSUMED', {
      companyId,
      sessionKey,
      attemptCount: sageImportResult.attemptCount || 1,
      resultCode: sageImportResult.resultCode,
      resultMessage: sageImportResult.resultMessage,
      stagingIds: invoiceResults.map(r => r.stagingId)
    });

    const deferredMessage =
      `Sage did not consume staged rows after ${sageImportResult.attemptCount || 1} automated import attempts. ` +
      `Batch left as PushedToSageStaging for retry on next scheduled run. SessionKey=${sessionKey}.`;

    for (const result of invoiceResults) {
      if (!result.pushed) continue;

      await markQuadientInvoiceFailed({
        stagingId: result.stagingId,
        status: 'PushedToSageStaging',
        sessionKey,
        message: deferredMessage
      });

      result.deferred = true;
      result.failed = false;
      result.failureMessage = null;
    }

    const companyResult = {
      companyId,
      sessionKey,
      invoiceCount: invoices.length,
      pushedCount,
      resumedCount,
      importedCount,
      failedCount,
      deferredCount: invoiceResults.filter(r => r.deferred).length,
      resultCode: -20,
      resultMessage: deferredMessage,
      invoices: invoiceResults
    };

    writeLog('quadient-invoice.log', 'COMPANY_BATCH_DEFERRED', companyResult);

    return companyResult;
  }

  for (const result of invoiceResults) {
    if (!result.pushed) {
      continue;
    }

    const voucherCheck = await verifySageVoucherCreated({
      companyId,
      tranNo: result.tranNo,
      vouchNo: result.vouchNo
    });

    if (voucherCheck) {
      importedCount++;

      await markQuadientInvoiceImported({
        stagingId: result.stagingId,
        sessionKey,
        voucherKey: voucherCheck.VoucherKey,
        tranId: voucherCheck.TranID,
        message: `Sage voucher created. VoucherKey=${voucherCheck.VoucherKey}; TranID=${voucherCheck.TranID || ''}; SessionKey=${sessionKey}`
      });

      result.imported = true;
      result.voucherKey = voucherCheck.VoucherKey;
      result.tranId = voucherCheck.TranID || null;

    } else {
      failedCount++;

      const migrationLogRows = await getMigrationLogRowsForInvoice({
        sessionKey,
        tranNo: result.tranNo
      });

      const failureMessage =
        migrationLogRows.length > 0
          ? migrationLogRows.map(r => r.Comment).filter(Boolean).join(' | ')
          : `Invoice was pushed to Sage DIM staging, but Sage did not consume the staged rows during the automated import call. SessionKey=${sessionKey}; TranNo=${result.tranNo}; VouchNo=${result.vouchNo}`;

      await markQuadientInvoiceFailed({
        stagingId: result.stagingId,
        status: 'SageImportFailed',
        message: failureMessage
      });

      await emailAccountingInvoiceImportFailure({
        stagingId: result.stagingId,
        invoiceNumber: result.invoiceNumber,
        companyId,
        vendorId: invoices.find(i => i.QuadientInvoiceStagingID === result.stagingId)?.VendorID || null,
        sessionKey,
        resultCode: sageImportResult.resultCode,
        attemptCount: sageImportResult.attemptCount,
        resultMessage: failureMessage,
        migrationLogRows
      });

      writeLog('quadient-invoice.log', 'COMPANY_BATCH_INVOICE_IMPORT_FAILED', {
        companyId,
        sessionKey,
        stagingId: result.stagingId,
        invoiceNumber: result.invoiceNumber,
        tranNo: result.tranNo,
        vouchNo: result.vouchNo,
        failureMessage
      });

      result.failed = true;
      result.failureMessage = failureMessage;
    }
  }

  const companyResult = {
    companyId,
    sessionKey,
    invoiceCount: invoices.length,
    pushedCount,
    resumedCount,
    importedCount,
    failedCount,
    resultCode: sageImportResult.resultCode,
    resultMessage: sageImportResult.resultMessage,
    invoices: invoiceResults
  };

  writeLog('quadient-invoice.log', 'COMPANY_BATCH_COMPLETED', companyResult);

  return companyResult;
}

async function createSageMigrationSession(pool, { companyId, userId = SAGE_IMPORT_USER_ID }) {
  const setupStepKey = 2200900;

  const result = await pool.request()
    .input('companyId', sql.VarChar(3), companyId)
    .input('setupStepKey', sql.Int, setupStepKey)
    .input('userId', sql.VarChar(5), userId)
    .query(`
      DECLARE @SessionKey INT;

      IF NOT EXISTS (
          SELECT 1
          FROM dbo.tsmCompanySetup
          WHERE CompanyID = @companyId
      )
      BEGIN
          INSERT INTO dbo.tsmCompanySetup
              (CompanyID, MigrateSourceSystem, MigrateLinkKey, MigrateSourceVersionNo)
          VALUES
              (@companyId, 0, NULL, 'Any');
      END;

      EXEC dbo.spGetNextSurrogateKey 'tsmMigrateSession', @SessionKey OUTPUT;

      INSERT INTO dbo.tsmMigrateSession
      (
          MigrateSessionKey,
          CompanyID,
          LastCompProcessMode,
          LastCompProcessNo,
          LastCompProcessTime,
          SessionType,
          SetupStepKey,
          StartTime,
          UserID
      )
      VALUES
      (
          @SessionKey,
          @companyId,
          1,
          0,
          NULL,
          0,
          @setupStepKey,
          GETDATE(),
          @userId
      );

      DELETE FROM dbo.tsmMigrateStepParamValue
      WHERE MigrateSessionKey = @SessionKey;

      SELECT @SessionKey AS SessionKey;
    `);

  return result.recordset[0].SessionKey;
}

async function runSagePendingApSessionImport(pool, { companyId, sessionKey }) {
  const request = pool.request();

  request.input('CompanyID', sql.VarChar(3), companyId);
  request.input('SessionKey', sql.Int, sessionKey);
  request.input('UserID', sql.VarChar(5), SAGE_IMPORT_USER_ID);
  request.output('ResultCode', sql.Int);
  request.output('ResultMessage', sql.VarChar(4000));

  const result = await request.execute('dbo.spQuadient_RunPendingAPVoucherSessionImport');

  return {
    sessionKey,
    resultCode: result.output.ResultCode,
    resultMessage: result.output.ResultMessage
  };
}

async function verifySageVoucherCreated({ companyId, tranNo, vouchNo }) {
  const result = await pool.request()
    .input('companyId', sql.VarChar(3), companyId)
    .input('tranNo', sql.VarChar(15), tranNo)
    .input('vouchNo', sql.VarChar(10), vouchNo)
    .query(`
      SELECT TOP 1
          VoucherKey,
          CompanyID,
          TranNo,
          TranID,
          VouchNo,
          TranStatus,
          TranType,
          TranAmtHC,
          'tapVoucherLog' AS SourceTable
      FROM dbo.tapVoucherLog
      WHERE CompanyID = @companyId
        AND TranNo = @tranNo
        AND VouchNo = @vouchNo

      UNION ALL

      SELECT TOP 1
          VoucherKey,
          CompanyID,
          TranNo,
          TranID,
          NULL AS VouchNo,
          NULL AS TranStatus,
          TranType,
          TranAmtHC,
          'tapPendVoucher' AS SourceTable
      FROM dbo.tapPendVoucher
      WHERE CompanyID = @companyId
        AND TranNo = @tranNo

      UNION ALL

      SELECT TOP 1
          VoucherKey,
          CompanyID,
          TranNo,
          TranID,
          NULL AS VouchNo,
          NULL AS TranStatus,
          TranType,
          TranAmtHC,
          'tapVoucher' AS SourceTable
      FROM dbo.tapVoucher
      WHERE CompanyID = @companyId
        AND TranNo = @tranNo

      ORDER BY VoucherKey DESC;
    `);

  return result.recordset.length > 0 ? result.recordset[0] : null;
}

async function getMigrationLogRowsForInvoice({ sessionKey, tranNo }) {
  const result = await pool.request()
    .input('sessionKey', sql.Int, sessionKey)
    .input('tranNoPrefix', sql.VarChar(50), `${tranNo}%`)
    .query(`
      SELECT
          EntryNo,
          SessionKey,
          Status,
          EntityID,
          ColumnID,
          ColumnValue,
          Comment
      FROM dbo.tdmMigrationLogWrk
      WHERE SessionKey = @sessionKey
        AND (
             EntityID LIKE @tranNoPrefix
          OR CONVERT(VARCHAR(4000), ColumnValue) LIKE @tranNoPrefix
        )
      ORDER BY EntryNo;
    `);

  return result.recordset;
}

async function markQuadientInvoiceRunning({ stagingId, sessionKey, message }) {
  await pool.request()
    .input('stagingId', sql.Int, stagingId)
    .input('sessionKey', sql.Int, sessionKey)
    .input('message', sql.NVarChar(sql.MAX), message || '')
    .query(`
      UPDATE dbo.QuadientInvoiceStaging
      SET
          ProcessingStatus = 'SageImportRunning',
          SageImportSessionKey = @sessionKey,
          ProcessingMessage = @message,
          ProcessedAt = GETDATE()
      WHERE QuadientInvoiceStagingID = @stagingId;
    `);
}

async function markQuadientInvoiceImported({ stagingId, sessionKey, voucherKey, tranId, message }) {
  await pool.request()
    .input('stagingId', sql.Int, stagingId)
    .input('sessionKey', sql.Int, sessionKey)
    .input('voucherKey', sql.Int, voucherKey)
    .input('tranId', sql.VarChar(20), tranId || '')
    .input('message', sql.NVarChar(sql.MAX), message || '')
    .query(`
      UPDATE dbo.QuadientInvoiceStaging
      SET
          ProcessingStatus = 'Imported',
          SageImportSessionKey = @sessionKey,
          SageVoucherKey = @voucherKey,
          ProcessingMessage = @message,
          ProcessedAt = GETDATE()
      WHERE QuadientInvoiceStagingID = @stagingId;
    `);
}

async function markQuadientInvoiceFailed({ stagingId, status = 'SageImportFailed', message, sessionKey = null }) {
  await pool.request()
    .input('stagingId', sql.Int, stagingId)
    .input('status', sql.NVarChar(50), status)
    .input('message', sql.NVarChar(sql.MAX), message || '')
    .input('sessionKey', sql.Int, sessionKey)
    .query(`
      UPDATE dbo.QuadientInvoiceStaging
      SET
          ProcessingStatus = @status,
          SageImportSessionKey = COALESCE(@sessionKey, SageImportSessionKey),
          ProcessingMessage = @message,
          ProcessedAt = GETDATE()
      WHERE QuadientInvoiceStagingID = @stagingId;
    `);
}

async function processThreeWayInvoice({ invoice }) {
  const stagingId = invoice.QuadientInvoiceStagingID;
  const invoiceNumber = invoice.InvoiceNumber;
  const companyId = invoice.CompanyID;
  const vendorId = invoice.VendorID;

  let validationBeforeImport = null;
  let dimResult = null;
  let sageImportResult = null;
  let voucherCheck = null;
  let postProcessResult = null;

  try {
    writeLog('quadient-invoice.log', 'THREE_WAY_VALIDATION_STARTED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId
    });

    validationBeforeImport = await validateThreeWayInvoice({
      stagingId,
      voucherKey: null
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_VALIDATION_RESULT', {
      stagingId,
      invoiceNumber,
      resultCode: validationBeforeImport.resultCode,
      resultMessage: validationBeforeImport.resultMessage
    });

    if (validationBeforeImport.resultCode !== 1) {
      const message =
        `3-way validation failed before Sage import. ${validationBeforeImport.resultMessage || ''}`;

      await markQuadientInvoiceThreeWayException({
        stagingId,
        message
      });

      await emailAccountingInvoiceImportFailure({
        invoiceNumber,
        vendorId,
        companyId,
        stagingId,
        invoiceType: 'PO_MATCHED',
        resultMessage: message
      });

      const error = new Error(message);
      error.code = 'THREE_WAY_VALIDATION_FAILED';
      error.statusCode = 409;
      error.details = {
        invoice,
        validationBeforeImport
      };
      throw error;
    }

    writeLog('quadient-invoice.log', 'THREE_WAY_SESSION_CREATE_STARTED', {
      stagingId,
      invoiceNumber,
      companyId
    });

    //const pool = await getPool();
    if (!pool) {
      throw new Error('SQL connection pool is not initialized.');
    }

    const sessionKey = await createSageMigrationSession(pool, {
      companyId,
      userId: SAGE_IMPORT_USER_ID
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_SESSION_CREATED', {
      stagingId,
      invoiceNumber,
      companyId,
      sessionKey
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_DIM_PUSH_STARTED', {
      stagingId,
      invoiceNumber,
      companyId,
      sessionKey
    });

    dimResult = await pushQuadientInvoiceToSageDim({
      stagingId,
      invoiceNumber,
      sessionKeyOverride: sessionKey
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_DIM_PUSH_RESULT', {
      stagingId,
      invoiceNumber,
      companyId,
      sessionKey: dimResult.sessionKey,
      detailCount: dimResult.detailCount,
      pendVoucherRowKey: dimResult.pendVoucherRowKey,
      processingStatus: dimResult.processingStatus
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_SAGE_IMPORT_STARTED', {
      stagingId,
      invoiceNumber,
      companyId,
      sessionKey: dimResult.sessionKey
    });

    sageImportResult = await runSagePendingApSessionImport(pool, {
      companyId,
      sessionKey: dimResult.sessionKey
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_SAGE_IMPORT_RESULT', {
      stagingId,
      invoiceNumber,
      companyId,
      sessionKey: dimResult.sessionKey,
      resultCode: sageImportResult.resultCode,
      resultMessage: sageImportResult.resultMessage
    });

    voucherCheck = await verifySageVoucherCreated({
      companyId,
      tranNo: dimResult.tranNo,
      vouchNo: `Q${String(stagingId).padStart(9, '0')}`
    });

    if (!voucherCheck || !voucherCheck.VoucherKey) {
      const message =
        `Sage import did not create a pending voucher for 3-way invoice. ` +
        `CompanyID=${companyId}, TranNo=${dimResult.tranNo}, SessionKey=${dimResult.sessionKey}.`;

      await markQuadientInvoiceThreeWayException({
        stagingId,
        message
      });

      await emailAccountingInvoiceImportFailure({
        invoiceNumber,
        vendorId,
        companyId,
        stagingId,
        invoiceType: 'PO_MATCHED',
        resultMessage: message
      });

      const error = new Error(message);
      error.code = 'THREE_WAY_VOUCHER_NOT_FOUND';
      error.statusCode = 500;
      error.details = {
        invoice,
        validationBeforeImport,
        dimResult,
        sageImportResult,
        voucherCheck
      };
      throw error;
    }

    writeLog('quadient-invoice.log', 'THREE_WAY_POSTPROCESS_STARTED', {
      stagingId,
      invoiceNumber,
      companyId,
      voucherKey: voucherCheck.VoucherKey
    });

    postProcessResult = await postProcessThreeWayVoucher({
      stagingId,
      voucherKey: voucherCheck.VoucherKey
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_POSTPROCESS_RESULT', {
      stagingId,
      invoiceNumber,
      companyId,
      voucherKey: voucherCheck.VoucherKey,
      resultCode: postProcessResult.resultCode,
      resultMessage: postProcessResult.resultMessage
    });

    if (postProcessResult.resultCode !== 1) {
      const message =
        `3-way post-process failed after Sage import. ${postProcessResult.resultMessage || ''}`;

      await markQuadientInvoiceThreeWayException({
        stagingId,
        message
      });

      await emailAccountingInvoiceImportFailure({
        invoiceNumber,
        vendorId,
        companyId,
        stagingId,
        invoiceType: 'PO_MATCHED',
        resultMessage: message
      });

      const error = new Error(message);
      error.code = 'THREE_WAY_POSTPROCESS_FAILED';
      error.statusCode = 500;
      error.details = {
        invoice,
        validationBeforeImport,
        dimResult,
        sageImportResult,
        voucherCheck,
        postProcessResult
      };
      throw error;
    }

    await markQuadientInvoiceImported({
      stagingId,
      sessionKey: dimResult.sessionKey,
      voucherKey: voucherCheck.VoucherKey,
      tranId: voucherCheck.TranID,
      message:
        `3-way PO matched invoice imported and post-processed successfully. ` +
        `VoucherKey=${voucherCheck.VoucherKey}, SessionKey=${dimResult.sessionKey}.`
    });

    writeLog('quadient-invoice.log', 'THREE_WAY_COMPLETED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      sessionKey: dimResult.sessionKey,
      voucherKey: voucherCheck.VoucherKey
    });

    return {
      status: 'three_way_completed',
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      validationBeforeImport,
      dimResult,
      sageImportResult,
      voucherCheck,
      postProcessResult
    };
  } catch (err) {
    writeLog('quadient-invoice.log', 'THREE_WAY_EXCEPTION', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      errorCode: err.code || null,
      errorMessage: err.message,
      stack: err.stack
    });

    throw err;
  }
}
async function initDb() {
    pool = await sql.connect(config);
    console.log('Connected to SQL Server');
}

app.post('/quadient/invoice/push-to-dim-test', async (req, res) => {
  if (!ENABLE_DIM_TEST_ENDPOINT) {
    return res.status(404).json({
      error: 'NOT_FOUND',
      message: 'DIM test endpoint is disabled'
    });
  }

  try {
    const stagingId = req.body.stagingId ?? null;
    const invoiceNumber = req.body.invoiceNumber ?? null;

    const result = await pushQuadientInvoiceToSageDim({
      stagingId,
      invoiceNumber
    });

    return res.status(200).json({
      status: 'pushed',
      ...result
    });

  } catch (err) {
    console.error('DIM test push failed:', err);

    return res.status(err.statusCode || 500).json({
      error: 'DIM_PUSH_FAILED',
      message: err.message
    });
  }
});

app.get('/health', (req, res) => {
    res.json({ status: 'OK' });
});

const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');

const swaggerDocument = YAML.load('./swagger/openapi.yaml');

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

function apiKeyAuth(req, res, next) {
  // console.log('--- API KEY AUTH START ---');
  // console.log('REQUIRE_API_KEY:', process.env.REQUIRE_API_KEY);

  if (process.env.REQUIRE_API_KEY !== 'true') {
    console.log('API key not required. Continuing.');
    return next();
  }

    const providedKey = String(
    req.get('x-api-key') ||
    req.header('x-api-key') ||
    req.query.apiKey ||
    req.query.api_key ||
    ''
    ).trim();

//   console.log('Provided key exists:', !!providedKey);
//   console.log('Expected key exists:', !!process.env.API_KEY);
//   console.log('Keys match:', providedKey === process.env.API_KEY);

  if (!providedKey || providedKey !== process.env.API_KEY) {
    console.log('AUTH FAILED - returning 401 from apiKeyAuth');
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing or invalid API key'
    });
  }

  //console.log('AUTH PASSED - calling next()');
  return next();
}
app.use(apiKeyAuth);

app.post('/quadient/invoice/import-ready-batches', async (req, res) => {
  if (batchImportRunning) {
    return res.status(409).json({
      error: 'BATCH_IMPORT_ALREADY_RUNNING',
      message: 'A Quadient Sage import batch is already running.'
    });
  }

  batchImportRunning = true;

  try {
    const result = await importReadyQuadientInvoiceBatches({
      batchSize: Number(req.query.batchSize || 100)
    });

    return res.json({
      status: 'completed',
      ...result
    });
  } catch (err) {
    writeLog('quadient-invoice.log', 'IMPORT_READY_BATCHES_FAILED', {
      message: err.message,
      stack: err.stack
    });

    return res.status(500).json({
      error: 'IMPORT_READY_BATCHES_FAILED',
      message: err.message
    });
  } finally {
    batchImportRunning = false;
  }
});

function decodeHtmlEntities(value) {
  if (value === null || value === undefined) {
    return value;
  }

  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function cleanString(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length === 0 ? null : text;
}

function normalizeInvoiceType(value) {
  const text = cleanString(value || 'PO_MATCHED');

  if (!text) return 'PO_MATCHED';

  const normalized = text
    .toUpperCase()
    .replace(/[\s-]+/g, '_');

  if (normalized === 'TWO_WAY' || normalized === '2_WAY' || normalized === 'NON_PO') {
    return 'TWO_WAY';
  }

  if (normalized === 'PO_MATCHED' || normalized === 'THREE_WAY' || normalized === '3_WAY') {
    return 'PO_MATCHED';
  }

  return normalized;
}

function normalizeInvoiceLineType(line) {
  const explicitType = cleanString(line.lineType);

  if (explicitType) {
    const normalized = explicitType
      .toUpperCase()
      .replace(/[\s-]+/g, '_');

    if (
      normalized === 'PO_MATCHED' ||
      normalized === 'PO' ||
      normalized === 'RECEIPT_MATCHED' ||
      normalized === 'RECEIVER_MATCHED'
    ) {
      return 'PO_MATCHED';
    }

    if (
      normalized === 'ADDITIONAL_CHARGE' ||
      normalized === 'NON_PO' ||
      normalized === 'FREIGHT' ||
      normalized === 'PACKAGING' ||
      normalized === 'MISC' ||
      normalized === 'MISC_CHARGE'
    ) {
      return 'ADDITIONAL_CHARGE';
    }

    return normalized;
  }

  if (line.poLineKey != null || line.rcvrLineKey != null) {
    return 'PO_MATCHED';
  }

  return 'ADDITIONAL_CHARGE';
}

app.get('/db-test', async (req, res) => {
    try {
        const result = await pool.request().query(`
            SELECT 
                DB_NAME() AS CurrentDB,
                SYSTEM_USER AS LoginUser,
                GETDATE() AS ServerTime
        `);

        res.json(result.recordset[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/companies', async (req, res) => {
  try {
    const result = await pool.request().query(`
      SELECT
          LTRIM(RTRIM(CompanyID)) AS companyId,
          LTRIM(RTRIM(CompanyName)) AS companyName
      FROM dbo.tsmCompany
      ORDER BY CompanyID;
    `);

    res.json({
      page: 1,
      pageSize: result.recordset.length,
      count: result.recordset.length,
      data: result.recordset
    });
  } catch (err) {
    console.error('Companies query failed:', err);

    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.listen(port, async () => {
    try {
        await initDb();
        console.log(`Server running on http://localhost:${port}`);
    } catch (err) {
        console.error('DB connection failed:', err);
    }
});

app.get('/vendors', async (req, res) => {
  try {
    const { page, pageSize, offset } = getPaging(req.query);
    const updatedSince = req.query.updatedSince || null;

    const request = pool.request()
      .input('updatedSince', sql.DateTime, updatedSince)
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize);

    const result = await request.query(`
      SELECT
          VendKey AS vendorKey,
          LTRIM(RTRIM(VendID)) AS vendorId,
          LTRIM(RTRIM(VendName)) AS vendorName,
          LTRIM(RTRIM(CompanyID)) AS companyId,
          CAST(
              CASE WHEN Status = 1 THEN 1 ELSE 0 END
              AS bit
          ) AS active,
          UpdateDate AS updatedAt
      FROM dbo.tapVendor
      WHERE
          (@updatedSince IS NULL OR UpdateDate >= @updatedSince)
      ORDER BY VendName, VendID
      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    res.json({
      page,
      pageSize,
      count: result.recordset.length,
      data: result.recordset
    });
  } catch (err) {
    console.error('Vendors query failed:', err);

    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/invoices', async (req, res) => {
  try {
    const {
      updatedSince = null,
      page = 1,
      pageSize = 100
    } = req.query;

    const safePage = Math.max(parseInt(page, 10) || 1, 1);
    const safePageSize = Math.min(Math.max(parseInt(pageSize, 10) || 100, 1), 500);
    const offset = (safePage - 1) * safePageSize;

    const request = pool.request()
      .input('updatedSince', updatedSince)
      .input('offset', offset)
      .input('pageSize', safePageSize);

    const result = await request.query(`
      SELECT
        inv.VoucherKey AS voucherKey,
        LTRIM(RTRIM(inv.CompanyID)) AS companyId,
        LTRIM(RTRIM(inv.TranID)) AS invoiceNumber,
        inv.TranDate AS invoiceDate,
        inv.PostDate AS postDate,
        inv.InvcRcptDate AS invoiceReceiptDate,
        inv.DueDate AS dueDate,
        inv.TranAmt AS invoiceAmount,
        inv.PurchAmt AS purchaseAmount,
        inv.Balance AS balance,
        inv.Status AS statusCode,
        CASE inv.Status
            WHEN 2 THEN 'Open'
            WHEN 1 THEN 'Closed'
            ELSE 'Unknown'
        END AS status,
        LTRIM(RTRIM(inv.TranCmnt)) AS invoiceDescription,
        inv.CreateDate AS createdAt,
        inv.UpdateDate AS updatedAt,
        inv.VendKey AS vendKey,
        LTRIM(RTRIM(v.VendID)) AS vendorId,
        LTRIM(RTRIM(v.VendName)) AS vendorName
      FROM dbo.tapVoucher inv
      INNER JOIN dbo.tapVendor v
        ON inv.VendKey = v.VendKey
      WHERE
        inv.Balance <> 0
        AND (@updatedSince IS NULL OR inv.UpdateDate >= @updatedSince)
      ORDER BY inv.UpdateDate DESC
      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    res.json({
      data: result.recordset,
      pagination: {
        page: safePage,
        pageSize: safePageSize
      }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/invoices-with-lines', async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize || '100', 10), 1), 500);
    const offset = (page - 1) * pageSize;

    const updatedSince = req.query.updatedSince || null;

    if (updatedSince && Number.isNaN(Date.parse(updatedSince))) {
      return res.status(400).json({
        error: 'VALIDATION_FAILED',
        message: 'updatedSince must be a valid date or date-time value'
      });
    }

    // ============================
    // STEP 1: Page invoice headers
    // ============================
    const headerRequest = pool.request()
      .input('updatedSince', sql.DateTime, updatedSince)
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize);

    const headerResult = await headerRequest.query(`
      SELECT
        inv.VoucherKey AS voucherKey,
        LTRIM(RTRIM(inv.CompanyID)) AS companyId,
        LTRIM(RTRIM(inv.TranID)) AS invoiceNumber,
        inv.TranDate AS invoiceDate,
        inv.PostDate AS postDate,
        inv.InvcRcptDate AS invoiceReceiptDate,
        inv.DueDate AS dueDate,
        inv.TranAmt AS invoiceAmount,
        inv.PurchAmt AS purchaseAmount,
        inv.Balance AS balance,
        inv.Status AS statusCode,
        CASE inv.Status
            WHEN 2 THEN 'Open'
            WHEN 1 THEN 'Closed'
            ELSE 'Unknown'
        END AS status,
        LTRIM(RTRIM(inv.TranCmnt)) AS invoiceDescription,
        inv.CreateDate AS createdAt,
        inv.UpdateDate AS updatedAt,
        inv.VendKey AS vendKey,
        LTRIM(RTRIM(v.VendID)) AS vendorId,
        LTRIM(RTRIM(v.VendName)) AS vendorName
      FROM dbo.tapVoucher inv
      INNER JOIN dbo.tapVendor v
          ON inv.VendKey = v.VendKey
      WHERE
          inv.Balance <> 0
          AND (@updatedSince IS NULL OR inv.UpdateDate >= @updatedSince)
      ORDER BY inv.UpdateDate DESC, inv.VoucherKey
      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    const invoices = headerResult.recordset;

    if (invoices.length === 0) {
      return res.json({
        page,
        pageSize,
        count: 0,
        data: []
      });
    }

    // ============================
    // STEP 2: Fetch lines for those invoices
    // ============================
    const voucherKeys = invoices.map(inv => inv.voucherKey);

    const lineRequest = pool.request();

    const voucherKeyParams = voucherKeys.map((voucherKey, index) => {
      const paramName = `voucherKey${index}`;
      lineRequest.input(paramName, sql.Int, voucherKey);
      return `@${paramName}`;
    });

    const lineResult = await lineRequest.query(`
      SELECT
          d.VoucherKey AS voucherKey,
          d.VoucherLineKey AS voucherLineKey,
          d.SeqNo AS lineNumber,
          d.POLineKey AS poLineKey,
          d.RcvrLineKey AS rcvrLineKey,
          d.ItemKey AS itemKey,
          LTRIM(RTRIM(d.Description)) AS description,
          LTRIM(RTRIM(d.ExtCmnt)) AS extendedComment,
          d.UnitCost AS unitCost,
          d.UnitCostExact AS unitCostExact,
          d.UnitMeasKey AS unitMeasKey,
          d.ExtAmt AS lineAmount,
          d.STaxClassKey AS sTaxClassKey,
          d.MatchStatus AS matchStatus,
          d.ReturnType AS returnType,
          LTRIM(RTRIM(d.TargetCompanyID)) AS targetCompanyId,

          po.POKey AS poKey,
          LTRIM(RTRIM(po.TranID)) AS poNumber,

          rl.RcvrKey AS receiptKey,
          LTRIM(RTRIM(r.TranID)) AS receiptNumber,
          r.TranDate AS receiptDate,

          pold.QtyOrd AS quantityOrdered,
          pold.QtyRcvd AS quantityReceived,
          pold.QtyInvcd AS quantityInvoiced,
          pold.QtyOpenToRcv AS quantityOpenToReceive,
          pold.QtyRtrnCredit AS quantityReturnedForCredit,
          pold.QtyRtrnReplacement AS quantityReturnedForReplacement,
          pold.GLAcctKey AS glAccountKey,

          LTRIM(RTRIM(gl.GLAcctNo)) AS glAccountNumber,
          LTRIM(RTRIM(gl.Description)) AS glAccountDescription,

          CASE
              WHEN d.UnitCost IS NOT NULL AND d.UnitCost <> 0 THEN d.ExtAmt / d.UnitCost
              ELSE NULL
          END AS calculatedInvoiceQuantity

      FROM dbo.tapVoucherDetl d

      LEFT JOIN dbo.tpoPOLine pol
          ON pol.POLineKey = d.POLineKey

      LEFT JOIN dbo.tpoPurchOrder po
          ON po.POKey = pol.POKey

      LEFT JOIN dbo.tpoRcvrLine rl
          ON rl.RcvrLineKey = d.RcvrLineKey

      LEFT JOIN dbo.tpoReceiver r
          ON r.RcvrKey = rl.RcvrKey

      LEFT JOIN dbo.tpoPOLineDist pold
          ON pold.POLineKey = d.POLineKey

      LEFT JOIN dbo.tglAccount gl
          ON gl.GLAcctKey = pold.GLAcctKey

      WHERE d.VoucherKey IN (${voucherKeyParams.join(', ')})
      ORDER BY d.VoucherKey, d.SeqNo, d.VoucherLineKey;
    `);

    // ============================
    // STEP 3: Group lines by VoucherKey
    // ============================
    const linesByVoucherKey = new Map();

    for (const line of lineResult.recordset) {
      if (!linesByVoucherKey.has(line.voucherKey)) {
        linesByVoucherKey.set(line.voucherKey, []);
      }

      const { voucherKey, ...lineData } = line;
      linesByVoucherKey.get(voucherKey).push(lineData);
    }

    const data = invoices.map(inv => ({
      ...inv,
      lines: linesByVoucherKey.get(inv.voucherKey) || []
    }));

    return res.json({
      page,
      pageSize,
      count: data.length,
      data
    });

  } catch (err) {
    console.error('Invoices with lines query failed:', err);

    return res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/invoice-lines', async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize || '100', 10), 1), 500);
    const offset = (page - 1) * pageSize;

    const updatedSince = req.query.updatedSince || null;
    const voucherKey = req.query.voucherKey ? parseInt(req.query.voucherKey, 10) : null;
    const invoiceNumber = req.query.invoiceNumber || null;

    if (req.query.voucherKey && Number.isNaN(voucherKey)) {
      return res.status(400).json({
        error: 'VALIDATION_FAILED',
        message: 'voucherKey must be a valid integer'
      });
    }

    const request = pool.request()
      .input('updatedSince', updatedSince)
      .input('voucherKey', voucherKey)
      .input('invoiceNumber', invoiceNumber)
      .input('offset', offset)
      .input('pageSize', pageSize);

    const result = await request.query(`
      SELECT
          d.VoucherKey AS voucherKey,
          LTRIM(RTRIM(inv.TranID)) AS invoiceNumber,
          inv.TranDate AS invoiceDate,
          inv.DueDate AS dueDate,
          LTRIM(RTRIM(inv.CompanyID)) AS companyId,

          inv.VendKey AS vendKey,
          LTRIM(RTRIM(v.VendID)) AS vendorId,
          LTRIM(RTRIM(v.VendName)) AS vendorName,

          d.VoucherLineKey AS voucherLineKey,
          d.SeqNo AS lineNumber,
          d.POLineKey AS poLineKey,
          d.RcvrLineKey AS rcvrLineKey,
          d.ItemKey AS itemKey,
          LTRIM(RTRIM(d.Description)) AS description,
          LTRIM(RTRIM(d.ExtCmnt)) AS extendedComment,
          d.UnitCost AS unitCost,
          d.UnitCostExact AS unitCostExact,
          d.UnitMeasKey AS unitMeasKey,
          d.ExtAmt AS lineAmount,
          d.STaxClassKey AS sTaxClassKey,
          d.MatchStatus AS matchStatus,
          d.ReturnType AS returnType,
          LTRIM(RTRIM(d.TargetCompanyID)) AS targetCompanyId,

          pold.QtyOrd AS quantityOrdered,
          pold.QtyRcvd AS quantityReceived,
          pold.QtyInvcd AS quantityInvoiced,
          pold.QtyOpenToRcv AS quantityOpenToReceive,
          pold.QtyRtrnCredit AS quantityReturnedForCredit,
          pold.QtyRtrnReplacement AS quantityReturnedForReplacement,
          pold.GLAcctKey AS glAccountKey,
          LTRIM(RTRIM(gl.GLAcctNo)) AS glAccountNumber,
          LTRIM(RTRIM(gl.Description)) AS glAccountDescription,

          CASE
              WHEN d.UnitCost IS NOT NULL AND d.UnitCost <> 0 THEN d.ExtAmt / d.UnitCost
              ELSE NULL
          END AS calculatedInvoiceQuantity

      FROM dbo.tapVoucherDetl d
        INNER JOIN dbo.tapVoucher inv
            ON d.VoucherKey = inv.VoucherKey
        INNER JOIN dbo.tapVendor v
            ON inv.VendKey = v.VendKey
        LEFT JOIN dbo.tpoPOLineDist pold
            ON pold.POLineKey = d.POLineKey
        LEFT JOIN dbo.tglAccount gl
            ON gl.GLAcctKey = pold.GLAcctKey
      

      WHERE
          inv.Balance <> 0
          AND (@updatedSince IS NULL OR inv.UpdateDate >= @updatedSince)
          AND (@voucherKey IS NULL OR d.VoucherKey = @voucherKey)
          AND (@invoiceNumber IS NULL OR inv.TranID = @invoiceNumber)

      ORDER BY inv.UpdateDate DESC, d.VoucherKey, d.SeqNo, d.VoucherLineKey

      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    return res.json({
      page,
      pageSize,
      count: result.recordset.length,
      data: result.recordset
    });

  } catch (err) {
    console.error('Invoice lines query failed:', err);

    return res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/gl-accounts', async (req, res) => {
  try {
    const requestedPageSize = parseInt(req.query.pageSize || '500', 10);
    console.log('Requested pageSize:', requestedPageSize);

    const pageSize = Math.min(Math.max(requestedPageSize || 500, 1), 1000);

    let offset;

    if (req.query.offset !== undefined) {
      offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    } else {
      const page = Math.max(parseInt(req.query.page || '1', 10), 1);
      offset = (page - 1) * pageSize;
    }

    const page = Math.floor(offset / pageSize) + 1;

    const startRow = offset + 1;
    const endRow = offset + pageSize;

    const updatedSince = req.query.updatedSince || null;

    const request = pool.request()
      .input('updatedSince', sql.DateTime, updatedSince)
      .input('startRow', sql.Int, startRow)
      .input('endRow', sql.Int, endRow);

    const result = await request.query(`
      WITH CurrentActiveAccounts AS (
          SELECT
              ga.GLAcctKey,
              ga.CompanyID,
              ga.GLAcctNo,
              ga.Description,
              ga.Status,
              ga.UpdateDate
          FROM dbo.tglAccount ga
          WHERE
              ga.Status = 1
              AND NOT EXISTS (
                  SELECT 1
                  FROM dbo.tglAccount newer
                  WHERE
                      newer.CompanyID = ga.CompanyID
                      AND newer.GLAcctNo = ga.GLAcctNo
                      AND (
                          newer.UpdateDate > ga.UpdateDate
                          OR (
                              newer.UpdateDate = ga.UpdateDate
                              AND newer.GLAcctKey > ga.GLAcctKey
                          )
                      )
              )
              AND (@updatedSince IS NULL OR ga.UpdateDate >= @updatedSince)
      ),
      NumberedAccounts AS (
          SELECT
              ROW_NUMBER() OVER (
                  ORDER BY CompanyID, GLAcctNo, GLAcctKey
              ) AS rowNum,
              COUNT(*) OVER () AS totalCount,
              GLAcctKey,
              CompanyID,
              GLAcctNo,
              Description,
              Status,
              UpdateDate
          FROM CurrentActiveAccounts
      )
      SELECT
          GLAcctKey AS glAccountKey,
          LTRIM(RTRIM(CompanyID)) AS companyId,
          LTRIM(RTRIM(GLAcctNo)) AS glAccountNumber,
          LTRIM(RTRIM(Description)) AS glAccountDescription,
          Status AS status,
          UpdateDate AS updatedAt,
          totalCount
      FROM NumberedAccounts
      WHERE rowNum BETWEEN @startRow AND @endRow
      ORDER BY rowNum;
    `);

    const totalCount = result.recordset.length > 0
      ? result.recordset[0].totalCount
      : 0;

    const data = result.recordset.map(row => {
      const { totalCount, ...account } = row;
      return account;
    });

    return res.json({
      page,
      pageSize,
      count: data.length,
      totalCount,
      totalPages: Math.ceil(totalCount / pageSize),
      data
    });

  } catch (err) {
    console.error('GL accounts query failed:', err);

    return res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/purchase-orders', async (req, res) => {
  try {
    const { updatedSince = null } = req.query;
    const { page, pageSize, offset } = getPaging(req.query);

    const request = pool.request()
      .input('updatedSince', updatedSince);

    const headerRequest = pool.request()
      .input('updatedSince', updatedSince)
      .input('offset', offset)
      .input('pageSize', pageSize);

    const headerResult = await headerRequest.query(`
      SELECT
          po.POKey AS poKey,
          po.VendKey AS vendKey,
          po.TranID AS poNumber,
          po.TranDate AS poDate,
          po.CompanyID AS companyId,
          v.VendID AS vendorId,
          v.VendName AS vendorName
      FROM dbo.tpoPurchOrder po
      INNER JOIN dbo.tapVendor v
          ON po.VendKey = v.VendKey
      WHERE
          (@updatedSince IS NULL
            OR po.CreateDate >= @updatedSince
            OR po.UpdateDate >= @updatedSince)
      ORDER BY
          CASE
              WHEN po.UpdateDate > po.CreateDate
                  THEN po.UpdateDate
              ELSE po.CreateDate
          END DESC,
          po.POKey DESC
      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    const purchaseOrders = headerResult.recordset;

    if (purchaseOrders.length === 0) {
      return res.json({
        page,
        pageSize,
        count: 0,
        data: []
      });
    }

    const poKeys = purchaseOrders.map(po => po.poKey);

    const lineRequest = pool.request();

    const poKeyParams = poKeys.map((poKey, index) => {
      const paramName = `poKey${index}`;
      lineRequest.input(paramName, poKey);
      return `@${paramName}`;
    });

    const lineResult = await lineRequest.query(`
      SELECT
          pol.POKey AS poKey,
          pol.POLineKey AS poLineKey,
          pol.POLineNo AS poLineNumber,
          pol.ItemKey AS itemKey,
          LTRIM(RTRIM(pol.Description)) AS lineDescription,
          pol.UnitCost AS unitCost,
          pol.ExtAmt AS lineAmount,

          pold.QtyOrd AS quantityOrdered,
          pold.QtyRcvd AS quantityReceived,
          pold.QtyInvcd AS quantityInvoiced,
          pold.QtyOpenToRcv AS quantityOpenToReceive,
          pold.QtyRtrnCredit AS quantityReturnedForCredit,
          pold.QtyRtrnReplacement AS quantityReturnedForReplacement,

          pold.GLAcctKey AS glAccountKey,
          LTRIM(RTRIM(gl.GLAcctNo)) AS glAccountNumber,
          LTRIM(RTRIM(gl.Description)) AS glAccountDescription,

          CASE
              WHEN pol.UnitCost IS NOT NULL AND pol.UnitCost <> 0 THEN pol.ExtAmt / pol.UnitCost
              ELSE NULL
          END AS calculatedQuantityOrdered

      FROM dbo.tpoPOLine pol

      LEFT JOIN dbo.tpoPOLineDist pold
          ON pold.POLineKey = pol.POLineKey

      LEFT JOIN dbo.tglAccount gl
          ON gl.GLAcctKey = pold.GLAcctKey

      WHERE pol.POKey IN (${poKeyParams.join(', ')})
      ORDER BY pol.POKey, pol.POLineNo;
    `);

    const linesByPoKey = new Map();

    for (const line of lineResult.recordset) {
      if (!linesByPoKey.has(line.poKey)) {
        linesByPoKey.set(line.poKey, []);
      }

      const { poKey, ...lineData } = line;
      linesByPoKey.get(poKey).push(lineData);
    }

    const data = purchaseOrders.map(po => ({
      ...po,
      lines: linesByPoKey.get(po.poKey) || []
    }));

    return res.json({
      page,
      pageSize,
      count: data.length,
      data
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/receipts', async (req, res) => {
  try {
    const { updatedSince = null } = req.query;
    const { page, pageSize, offset } = getPaging(req.query);

    const request = pool.request()
      .input('updatedSince', updatedSince)
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize);
    const result = await request.query(`
      SELECT
        rcv.RcvrKey AS receiptKey,
        LTRIM(RTRIM(rcv.TranID)) AS receiptNumber,
        rcv.TranDate AS receiptDate,
        LTRIM(RTRIM(rcv.CompanyID)) AS companyId,

        LTRIM(RTRIM(v.VendID)) AS vendorId,
        LTRIM(RTRIM(v.VendName)) AS vendorName,

        line.RcvrLineKey AS receiptLineKey,
        line.SeqNo AS receiptLineNumber,
        line.POLineKey AS poLineKey,
        line.UnitCost AS unitCost,
        line.TaxAmt AS taxAmount,

        po.POKey AS poKey,
        LTRIM(RTRIM(po.TranID)) AS poNumber,
        pol.POLineNo AS poLineNumber,
        pol.ItemKey AS itemKey,
        LTRIM(RTRIM(pol.Description)) AS lineDescription,

        pold.QtyOrd AS quantityOrdered,
        rld.QtyRcvd AS quantityReceived,
        rld.QtyRcvdInSrcUOM AS quantityReceivedSourceUOM,
        pold.QtyRcvd AS poCumulativeQuantityReceived,
        pold.QtyInvcd AS quantityInvoiced,
        pold.QtyOpenToRcv AS quantityOpenToReceive,
        pold.QtyRtrnCredit AS quantityReturnedForCredit,
        pold.QtyRtrnReplacement AS quantityReturnedForReplacement,
        pold.GLAcctKey AS glAccountKey

      FROM dbo.tpoReceiver rcv
      INNER JOIN dbo.tpoRcvrLine line
        ON rcv.RcvrKey = line.RcvrKey
      INNER JOIN dbo.tapVendor v
        ON rcv.VendKey = v.VendKey
      LEFT JOIN dbo.tpoPOLine pol
        ON line.POLineKey = pol.POLineKey
      LEFT JOIN dbo.tpoPurchOrder po
        ON pol.POKey = po.POKey
      LEFT JOIN dbo.tpoPOLineDist pold
        ON pold.POLineKey = line.POLineKey
      LEFT JOIN (
          SELECT
              RcvrLineKey,
              SUM(QtyRcvd) AS QtyRcvd,
              SUM(QtyRcvdInSrcUOM) AS QtyRcvdInSrcUOM
          FROM dbo.tpoRcvrLineDist
          GROUP BY RcvrLineKey
      ) rld
          ON rld.RcvrLineKey = line.RcvrLineKey

      WHERE
        (@updatedSince IS NULL
          OR rcv.CreateDate >= @updatedSince
          OR rcv.UpdateDate >= @updatedSince)

      ORDER BY rcv.CreateDate DESC,
          rcv.TranID,
          line.SeqNo,
          line.RcvrLineKey

      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    res.json({
      data: result.recordset,
      pagination: { page, pageSize }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/customers', async (req, res) => {
  try {
    const { page, pageSize, offset } = getPaging(req.query);
    const updatedSince = req.query.updatedSince || null;

    const request = pool.request()
      .input('updatedSince', sql.DateTime, updatedSince)
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize);

    const result = await request.query(`
      SELECT
          CustKey AS customerKey,
          LTRIM(RTRIM(REPLACE(REPLACE(CustID, CHAR(13), ''), CHAR(10), ''))) AS customerId,
          LTRIM(RTRIM(REPLACE(REPLACE(CustName, CHAR(13), ' '), CHAR(10), ' '))) AS customerName,
          LTRIM(RTRIM(CompanyID)) AS companyId,
          UpdateDate AS updatedAt
      FROM dbo.tarCustomer
      WHERE
          (@updatedSince IS NULL OR UpdateDate >= @updatedSince)
      ORDER BY CustName, CustID
      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    res.json({
      page,
      pageSize,
      count: result.recordset.length,
      data: result.recordset
    });

  } catch (err) {
    console.error('Customers query failed:', err);

    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

app.get('/statements', async (req, res) => {
  try {
    const { updatedSince = null, customerId = null } = req.query;
    const { page, pageSize, offset } = getPaging(req.query);

    const request = pool.request()
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize)
      .input('updatedSince', updatedSince)
      .input('customerId', customerId);

    const result = await request.query(`
      SELECT
        c.CustKey AS customerKey,
        c.CustID AS customerId,
        c.CustName AS customerName,

        inv.InvcKey AS invoiceKey,
        inv.TranID AS invoiceNumber,
        inv.TranDate AS invoiceDate,
        inv.DueDate AS dueDate,
        inv.TranAmt AS invoiceAmount,
        inv.Balance AS balance,
        inv.Status AS statusCode,
        inv.UpdateDate AS updatedAt

      FROM dbo.tarInvoice inv
      INNER JOIN dbo.tarCustomer c
        ON inv.CustKey = c.CustKey

      WHERE
        inv.Balance <> 0
        AND (@updatedSince IS NULL OR inv.UpdateDate >= @updatedSince)
        AND (@customerId IS NULL OR c.CustID = @customerId)

      ORDER BY c.CustID, inv.TranDate DESC

      OFFSET @offset ROWS
      FETCH NEXT @pageSize ROWS ONLY;
    `);

    res.json({
      data: result.recordset,
      pagination: { page, pageSize }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'QUERY_FAILED',
      message: err.message
    });
  }
});

async function runSagePendingApImport(pool, { companyId, tranNo, vendId }) {
  const request = pool.request();

  const sageVendId = decodeHtmlEntities(vendId || '').trim();

  request.input('CompanyID', sql.VarChar(3), companyId);
  request.input('TranNo', sql.VarChar(30), tranNo);
  request.input('VendID', sql.VarChar(12), sageVendId);
  request.input('UserID', sql.VarChar(5), SAGE_IMPORT_USER_ID);

  request.output('SessionKey', sql.Int);
  request.output('ResultCode', sql.Int);
  request.output('ResultMessage', sql.VarChar(4000));

  const result = await request.execute('dbo.spQuadient_RunPendingAPVoucherImport');

  return {
    sessionKey: result.output.SessionKey,
    resultCode: result.output.ResultCode,
    resultMessage: result.output.ResultMessage
  };
}

async function getMigrationLogRows(pool, sessionKey) {
  if (!sessionKey) return [];

  const result = await pool.request()
    .input('sessionKey', sql.Int, sessionKey)
    .query(`
      SELECT
          EntryNo,
          Status,
          EntityID,
          ColumnID,
          ColumnValue,
          Comment
      FROM dbo.tdmMigrationLogWrk
      WHERE SessionKey = @sessionKey
      ORDER BY EntryNo;
    `);

  return result.recordset || [];
}

function formatMigrationLogRows(rows) {
  if (!rows || rows.length === 0) {
    return 'No rows were found in dbo.tdmMigrationLogWrk for this session.';
  }

  return rows.map(row => {
    return [
      `EntryNo: ${row.EntryNo}`,
      `Status: ${row.Status || ''}`,
      `EntityID: ${row.EntityID || ''}`,
      `ColumnID: ${row.ColumnID || ''}`,
      `ColumnValue: ${row.ColumnValue || ''}`,
      `Comment: ${row.Comment || ''}`
    ].join('\n');
  }).join('\n\n');
}

/*
  Replace this with your existing email-sending method if the app already has one.
  This function intentionally does not throw back to the Quadient endpoint.
*/
async function emailAccountingInvoiceImportFailure({
  stagingId,
  invoiceNumber,
  companyId,
  vendorId,
  sessionKey,
  resultCode,
  attemptCount,
  resultMessage,
  migrationLogRows,
  error,
  invoiceType = 'TWO_WAY',
  intakeRejected = false
}) {
  const to = process.env.AP_IMPORT_FAILURE_EMAIL_TO;
  const cc = process.env.AP_IMPORT_FAILURE_EMAIL_CC || undefined;
  if (!to) {
    writeLog('quadient-invoice.log', 'AP_IMPORT_FAILURE_EMAIL_SKIPPED', {
      reason: 'AP_IMPORT_FAILURE_EMAIL_TO is not configured',
      stagingId,
      invoiceNumber
    });
    return false;
  }

  const migrationLogText =
    migrationLogRows && migrationLogRows.length > 0
      ? migrationLogRows.map(row =>
          [
            `EntryNo: ${row.EntryNo ?? ''}`,
            `Status: ${row.Status ?? ''}`,
            `EntityID: ${row.EntityID ?? ''}`,
            `ColumnID: ${row.ColumnID ?? ''}`,
            `ColumnValue: ${row.ColumnValue ?? ''}`,
            `Comment: ${row.Comment ?? ''}`
          ].join('\n')
        ).join('\n\n')
      : 'No rows were found in dbo.tdmMigrationLogWrk for this session.';

  const isThreeWay = normalizeInvoiceType(invoiceType) === 'PO_MATCHED';
  const subject = intakeRejected
    ? `Quadient INVOICE REJECTED - ${companyId || '?'} - ${invoiceNumber || '?'}`
    : isThreeWay
      ? `Sage 3-WAY FAILED - ${companyId || '?'} - ${invoiceNumber || stagingId}`
      : `Sage AP import failed for Quadient invoice ${invoiceNumber || stagingId}`;

  const body = [
    intakeRejected
      ? 'Quadient invoice intake REJECTED the submitted JSON before staging. No Sage invoice was created.'
      : isThreeWay
        ? 'A Quadient PO_MATCHED invoice failed native Sage three-way processing.'
        : 'A Quadient invoice was received and stored successfully, but the Sage Pending AP Voucher import failed.',
    '',
    `Invoice Type: ${isThreeWay ? 'PO_MATCHED' : 'TWO_WAY'}`,
    `Staging ID: ${stagingId ?? ''}`,
    `Invoice Number / TranNo: ${invoiceNumber || ''}`,
    `Company: ${companyId || ''}`,
    `Vendor ID: ${vendorId || ''}`,
    `SessionKey: ${sessionKey ?? ''}`,
    `ResultCode: ${resultCode ?? ''}`,
    `Attempts: ${attemptCount || 1}`,
    `ResultMessage: ${resultMessage || ''}`,
    ...(isThreeWay ? [] : ['', 'Migration Log:', migrationLogText]),
    ...(error ? ['', 'Exception:', error.stack || error.message || String(error)] : [])
  ].join('\n');

  writeLog('quadient-invoice.log', 'AP_IMPORT_FAILURE_EMAIL_BODY', {
    to,
    cc,
    subject,
    body
  });

  try {
    const mailResult = await sendEmail({
      to,
      cc,
      subject,
      text: body
    });

    writeLog('quadient-invoice.log', 'AP_IMPORT_FAILURE_EMAIL_SENT', {
      stagingId,
      invoiceNumber,
      messageId: mailResult.messageId || null
    });
    return true;
  } catch (mailErr) {
    writeLog('quadient-invoice.log', 'AP_IMPORT_FAILURE_EMAIL_FAILED', {
      stagingId,
      invoiceNumber,
      message: mailErr.message,
      stack: mailErr.stack
    });
    return false;
  }
}

async function processQuadientInvoiceToSageImport({ stagingId, payload }) {
  console.log(`Processing Quadient invoice staging ID ${stagingId} for Sage import...`);
  console.log('Payload:', payload);
  const invoiceNumber = cleanString(payload.invoiceNumber);
  const companyId = cleanString(payload.companyId);
  const vendorId = cleanString(payload.vendorId);

  let dimResult = null;
  let importResult = null;
  let migrationLogRows = [];

  try {
    writeLog('quadient-invoice.log', 'SAGE_IMPORT_STARTED', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId
    });

    /*
      This should be your existing function that reads QuadientInvoiceStaging /
      QuadientInvoiceLineStaging and inserts into StgPendVoucher / StgVoucherDetl.

      It should return at least:
        {
          tranNo: '...',
          vendId: '...',
          companyId: '...'
        }

      If your function already derives tranNo from invoiceNumber, that is fine.
    */
    dimResult = await pushQuadientInvoiceToSageDim({
      stagingId
    });

    importResult = await runSagePendingApImport(pool, {
      companyId: dimResult.companyId || companyId,
      tranNo: dimResult.tranNo,
      vendId: dimResult.vendId || vendorId
    });

    migrationLogRows = await getMigrationLogRows(pool, importResult.sessionKey);

    if (importResult.resultCode === 1) {
      await pool.request()
        .input('stagingId', sql.Int, stagingId)
        .query(`
          UPDATE dbo.QuadientInvoiceStaging
          SET ProcessingStatus = 'Imported'
          WHERE QuadientInvoiceStagingID = @stagingId;
        `);

      writeLog('quadient-invoice.log', 'SAGE_IMPORT_SUCCEEDED', {
        stagingId,
        invoiceNumber,
        companyId: dimResult.companyId || companyId,
        vendId: dimResult.vendId || vendorId,
        tranNo: dimResult.tranNo,
        sessionKey: importResult.sessionKey,
        resultCode: importResult.resultCode,
        resultMessage: importResult.resultMessage
      });

      return;
    }

    await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .query(`
        UPDATE dbo.QuadientInvoiceStaging
        SET ProcessingStatus = 'SageImportFailed'
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    writeLog('quadient-invoice.log', 'SAGE_IMPORT_FAILED', {
      stagingId,
      invoiceNumber,
      companyId: dimResult.companyId || companyId,
      vendId: dimResult.vendId || vendorId,
      tranNo: dimResult.tranNo,
      sessionKey: importResult.sessionKey,
      resultCode: importResult.resultCode,
      resultMessage: importResult.resultMessage,
      migrationLogRows
    });

    await emailAccountingInvoiceImportFailure({
      stagingId,
      invoiceNumber,
      companyId: dimResult.companyId || companyId,
      vendorId,
      vendId: dimResult.vendId || vendorId,
      sessionKey: importResult.sessionKey,
      resultCode: importResult.resultCode,
      resultMessage: importResult.resultMessage,
      migrationLogRows
    });

  } catch (err) {
    writeLog('quadient-invoice.log', 'SAGE_IMPORT_EXCEPTION', {
      stagingId,
      invoiceNumber,
      companyId,
      vendorId,
      dimResult,
      importResult,
      message: err.message,
      stack: err.stack
    });

    try {
      await pool.request()
        .input('stagingId', sql.Int, stagingId)
        .query(`
          UPDATE dbo.QuadientInvoiceStaging
          SET ProcessingStatus = 'SageImportFailed'
          WHERE QuadientInvoiceStagingID = @stagingId;
        `);
    } catch (statusErr) {
      writeLog('quadient-invoice.log', 'SAGE_IMPORT_STATUS_UPDATE_FAILED', {
        stagingId,
        message: statusErr.message,
        stack: statusErr.stack
      });
    }

    try {
      await emailAccountingInvoiceImportFailure({
        stagingId,
        invoiceNumber,
        companyId,
        vendorId,
        sessionKey: importResult?.sessionKey,
        resultCode: importResult?.resultCode ?? -999,
        resultMessage: importResult?.resultMessage || err.message,
        migrationLogRows,
        error: err
      });
    } catch (emailErr) {
      writeLog('quadient-invoice.log', 'AP_IMPORT_FAILURE_EMAIL_FAILED', {
        stagingId,
        invoiceNumber,
        message: emailErr.message,
        stack: emailErr.stack
      });
    }
  }
}

app.post('/quadient/invoice/reprocess/:stagingId', async (req, res) => {
  const stagingId = Number(req.params.stagingId);

  if (!Number.isInteger(stagingId) || stagingId <= 0) {
    return res.status(400).json({
      error: 'INVALID_STAGING_ID',
      message: 'A valid numeric stagingId is required.'
    });
  }

  try {
    const invoiceResult = await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .query(`
        SELECT
            QuadientInvoiceStagingID,
            InvoiceNumber,
            VendKey,
            VendorID,
            CompanyID,
            ProcessingStatus
        FROM dbo.QuadientInvoiceStaging
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    if (invoiceResult.recordset.length === 0) {
      return res.status(404).json({
        error: 'STAGING_ROW_NOT_FOUND',
        message: `No QuadientInvoiceStaging row found for ID ${stagingId}.`
      });
    }

    const invoice = invoiceResult.recordset[0];

    await pool.request()
      .input('stagingId', sql.Int, stagingId)
      .query(`
        UPDATE dbo.QuadientInvoiceStaging
        SET ProcessingStatus = 'ReadyForDIM'
        WHERE QuadientInvoiceStagingID = @stagingId;
      `);

    writeLog('quadient-invoice.log', 'MANUAL_REPROCESS_STARTED', {
      stagingId,
      invoiceNumber: invoice.InvoiceNumber,
      vendorId: invoice.VendorID,
      companyId: invoice.CompanyID
    });

    writeLog('quadient-invoice.log', 'INVOICE_READY_FOR_BATCH_IMPORT', {
      stagingId,
      invoiceNumber: invoice.InvoiceNumber,
      companyId: invoice.CompanyID || null,
      vendorId: invoice.VendorID || null
    });

    // setImmediate(() => {
    //   processQuadientInvoiceToSageImport({
    //     stagingId,
    //     payload: {
    //       invoiceNumber: invoice.InvoiceNumber,
    //       vendorKey: invoice.VendKey,
    //       vendorId: invoice.VendorID,
    //       companyId: invoice.CompanyID
    //     }
    //   }).catch(err => {
    //     writeLog('quadient-invoice.log', 'MANUAL_REPROCESS_UNHANDLED_ERROR', {
    //       stagingId,
    //       invoiceNumber: invoice.InvoiceNumber,
    //       message: err.message,
    //       stack: err.stack
    //     });
    //   });
    // });

    return res.status(202).json({
      status: 'reprocess_started',
      stagingId,
      invoiceNumber: invoice.InvoiceNumber,
      vendorId: invoice.VendorID,
      companyId: invoice.CompanyID
    });

  } catch (err) {
    writeLog('quadient-invoice.log', 'MANUAL_REPROCESS_FAILED_TO_START', {
      stagingId,
      message: err.message,
      stack: err.stack
    });

    return res.status(500).json({
      error: 'MANUAL_REPROCESS_FAILED_TO_START',
      message: err.message
    });
  }
});

app.post('/quadient/test-error-email', async (req, res) => {
  try {
    const testType = normalizeInvoiceType(req.body?.invoiceType || 'TWO_WAY');
    if (!['TWO_WAY', 'PO_MATCHED'].includes(testType)) {
      return res.status(400).json({ error: 'INVALID_INVOICE_TYPE' });
    }
    const delivered = await emailAccountingInvoiceImportFailure({
      stagingId: 999999,
      invoiceNumber: 'TEST-EMAIL',
      companyId: 'ANA',
      vendorId: 'TESTVEND',
      invoiceType: testType,
      sessionKey: testType === 'TWO_WAY' ? 12345 : null,
      resultCode: -1,
      resultMessage: `This is a test ${testType} Sage AP import failure email.`,
      migrationLogRows: [
        {
          EntryNo: 1,
          Status: 'Failure',
          EntityID: 'TEST-EMAIL - IN',
          ColumnID: 'GLAcctNo',
          ColumnValue: '',
          Comment: 'Test failure message'
        }
      ]
    });

    if (!delivered) {
      return res.status(503).json({
        error: 'EMAIL_TEST_NOT_SENT',
        message: 'SMTP send failed or notification recipient not configured; inspect quadient-invoice.log.'
      });
    }
    res.json({ status: 'sent', invoiceType: testType });
  } catch (err) {
    res.status(500).json({
      error: 'EMAIL_TEST_FAILED',
      message: err.message
    });
  }
});

function makeInvoiceIntakeError(statusCode, errorCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.errorCode = errorCode;
  err.extra = extra;
  return err;
}

app.post('/quadient/invoice', async (req, res) => {
  let payload = req.body;

  if (Array.isArray(payload)) {
    if (payload.length !== 1) {
      writeLog('quadient-invoice.log', 'INVOICE_PAYLOAD_ARRAY_REJECTED', {
        arrayLength: payload.length
      });

      return res.status(400).json({
        error: 'VALIDATION_FAILED',
        message: 'Expected a single invoice object or an array containing exactly one invoice',
        details: [`Received array with ${payload.length} invoices`]
      });
    }

    payload = payload[0];

    writeLog('quadient-invoice.log', 'INVOICE_PAYLOAD_ARRAY_UNWRAPPED', {
      arrayLength: 1,
      invoiceNumber: payload?.invoiceNumber || null
    });
  }

  const rawPayloadJson = JSON.stringify(payload);

  const validationErrors = validateQuadientInvoice(payload);

  if (validationErrors.length > 0) {
    writeLog('quadient-invoice.log', 'INVOICE_VALIDATION_FAILED', {
      invoiceNumber: payload?.invoiceNumber || null,
      errors: validationErrors,
      payload
    });

    // Notify accounting only for the newly approved mandatory-description rule.
    // Generic bad requests still receive HTTP 400 without generating email noise.
    const descriptionFailures = validationErrors.filter(e =>
      e.includes('description is mandatory for ADDITIONAL_CHARGE')
    );
    if (descriptionFailures.length > 0) {
      await emailAccountingInvoiceImportFailure({
        stagingId: null,
        invoiceNumber: payload?.invoiceNumber || null,
        companyId: payload?.companyId || null,
        vendorId: payload?.vendorId || null,
        invoiceType: normalizeInvoiceType(payload?.invoiceType || 'PO_MATCHED'),
        intakeRejected: true,
        resultCode: 400,
        attemptCount: 1,
        resultMessage: descriptionFailures.join(' | '),
        migrationLogRows: []
      });
    }

    return res.status(400).json({
      error: 'VALIDATION_FAILED',
      message: 'Invoice payload failed validation',
      details: validationErrors
    });
  }

  const normalizedVendorId =
    decodeHtmlEntities(payload.vendorId || '').trim();

  let sageVendor;

  try {
    sageVendor = await resolveSageVendor({
      companyId: cleanString(payload.companyId),
      vendorId: normalizedVendorId,
      vendorKey: payload.vendorKey ?? null
    });
  } catch (err) {
    writeLog('quadient-invoice.log', 'VENDOR_VALIDATION_FAILED', {
      invoiceNumber: payload.invoiceNumber || null,
      companyId: payload.companyId || null,
      vendorIdReceived: payload.vendorId || null,
      normalizedVendorId,
      vendorKey: payload.vendorKey ?? null,
      message: err.message
    });

    return res.status(400).json({
      error: 'INVALID_VENDOR',
      message: err.message
    });
  }

  const sageVendorId = cleanString(sageVendor.VendID);
  const sageVendorKey = sageVendor.VendKey;

  // Duplicate detection and all staging mutations happen under one SQL
  // transaction. The transaction-scoped application lock also protects
  // concurrent first submissions for the same company/vendor/invoice key.
  const transaction = new sql.Transaction(pool);
  let transactionStarted = false;

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    transactionStarted = true;

    const invoiceType = normalizeInvoiceType(payload.invoiceType || 'PO_MATCHED');
    const processingStatus = invoiceType === 'PO_MATCHED'
      ? 'ThreeWayPending'
      : 'ReadyForDIM';
    const companyId = cleanString(payload.companyId);
    const invoiceNumber = cleanString(payload.invoiceNumber);
    const tranNo = invoiceNumber.substring(0, 15);

    const invoiceIdentity = [companyId, sageVendorId, invoiceNumber]
      .map(value => String(value).trim().toUpperCase()).join('|');
    const lockResource = 'QuadientInvoice:' + crypto
      .createHash('sha256').update(invoiceIdentity).digest('hex');

    const lockResult = await new sql.Request(transaction)
      .input('resource', sql.NVarChar(255), lockResource)
      .query(`
        DECLARE @LockResult int;
        EXEC @LockResult = sys.sp_getapplock
          @Resource = @resource,
          @LockMode = 'Exclusive',
          @LockOwner = 'Transaction',
          @LockTimeout = 15000;
        SELECT @LockResult AS LockResult;
      `);
    if (lockResult.recordset[0].LockResult < 0) {
      throw makeInvoiceIntakeError(503, 'INVOICE_LOCK_TIMEOUT',
        'Could not obtain an exclusive invoice-receipt lock. Retry later.');
    }

    const duplicateResult = await new sql.Request(transaction)
      .input('companyId', sql.NVarChar(10), companyId)
      .input('vendorId', sql.NVarChar(50), sageVendorId)
      .input('invoiceNumber', sql.NVarChar(50), invoiceNumber)
      .query(`
        SELECT
          QuadientInvoiceStagingID,
          InvoiceNumber,
          CompanyID,
          VendorID,
          VendKey,
          InvoiceType,
          ProcessingStatus,
          ProcessingMessage,
          SageImportSessionKey,
          SageVoucherKey,
          RawPayload,
          CreatedAt
        FROM dbo.QuadientInvoiceStaging WITH (UPDLOCK, HOLDLOCK)
        WHERE UPPER(LTRIM(RTRIM(CompanyID))) = UPPER(LTRIM(RTRIM(@companyId)))
          AND UPPER(LTRIM(RTRIM(VendorID))) = UPPER(LTRIM(RTRIM(@vendorId)))
          AND UPPER(LTRIM(RTRIM(InvoiceNumber))) = UPPER(LTRIM(RTRIM(@invoiceNumber)))
        ORDER BY QuadientInvoiceStagingID DESC;
      `);

    // Fail closed if historical duplicate rows already exist. We should not
    // guess which one is authoritative, even if the newest one has failed.
    if (duplicateResult.recordset.length > 1) {
      throw makeInvoiceIntakeError(409, 'MULTIPLE_EXISTING_INVOICES',
        'Multiple staging rows exist for this invoice. Manual review required.');
    }

    const existing = duplicateResult.recordset[0] || null;
    let previousStatus = null;
    let stagingId;
    let exportDate;

    if (existing) {
      previousStatus = existing.ProcessingStatus;

      // Phase 1: only the native three-way failure state. Other failures
      // may have left DIM staging, import sessions, or vouchers behind.
      if (existing.ProcessingStatus !== 'ThreeWayError' ||
          normalizeInvoiceType(existing.InvoiceType) !== 'PO_MATCHED' ||
          existing.SageImportSessionKey != null ||
          existing.SageVoucherKey != null ||
          Number(existing.VendKey) !== Number(sageVendorKey)) {
        throw makeInvoiceIntakeError(409, 'DUPLICATE_INVOICE',
          'Invoice already received; its state is not eligible for automatic replacement.', {
            existingStagingId: existing.QuadientInvoiceStagingID,
            processingStatus: previousStatus
          });
      }

      // On a correction, the type must be explicitly sent by Quadient.
      // Never infer PO_MATCHED from a missing field on a replacement.
      if (!cleanString(payload.invoiceType)) {
        throw makeInvoiceIntakeError(400, 'INVOICE_TYPE_REQUIRED_ON_CORRECTION',
          'Corrected invoice submissions must explicitly provide invoiceType.');
      }

      // Do not erase or retry an unchanged failed payload. A corrected
      // submission must actually change the original JSON.
      if (existing.RawPayload === rawPayloadJson) {
        throw makeInvoiceIntakeError(409, 'UNCHANGED_FAILED_INVOICE',
          'Invoice previously failed and the resubmitted payload is unchanged.', {
            existingStagingId: existing.QuadientInvoiceStagingID,
            processingStatus: previousStatus
          });
      }

      // Sage checks are deliberately conservative. Native Sage processing
      // may have committed before a later API step failed; null staging
      // keys alone are NOT proof that no voucher exists.
      const sageCheck = await new sql.Request(transaction)
        .input('companyId', sql.VarChar(3), companyId)
        .input('tranNo', sql.VarChar(15), tranNo)
        .input('vendKey', sql.Int, sageVendorKey)
        .input('stagingId', sql.Int, existing.QuadientInvoiceStagingID)
        .query(`
          SELECT
            CASE WHEN EXISTS (
              SELECT 1 FROM dbo.tapPendVoucher
              WHERE CompanyID = @companyId AND TranNo = @tranNo
            ) OR EXISTS (
              SELECT 1 FROM dbo.tapVoucher
              WHERE CompanyID = @companyId AND TranNo = @tranNo
            ) OR EXISTS (
              SELECT 1 FROM dbo.tapVoucherLog
              WHERE CompanyID = @companyId AND TranNo = @tranNo
            ) THEN 1 ELSE 0 END AS SageVoucherExists,
            CASE WHEN EXISTS (
              SELECT 1 FROM dbo.StgPendVoucher sp
              WHERE sp.TranNo = @tranNo
                AND (
                  NOT EXISTS (
                    SELECT 1 FROM dbo.tsmMigrateSession ms
                    WHERE ms.MigrateSessionKey = sp.SessionKey
                  )
                  OR EXISTS (
                    SELECT 1 FROM dbo.tsmMigrateSession ms
                    WHERE ms.MigrateSessionKey = sp.SessionKey
                      AND ms.CompanyID = @companyId
                  )
                )
            ) OR EXISTS (
              SELECT 1 FROM dbo.StgVoucherDetl sd
              WHERE sd.TranNo = @tranNo
                AND (
                  NOT EXISTS (
                    SELECT 1 FROM dbo.tsmMigrateSession ms
                    WHERE ms.MigrateSessionKey = sd.SessionKey
                  )
                  OR EXISTS (
                    SELECT 1 FROM dbo.tsmMigrateSession ms
                    WHERE ms.MigrateSessionKey = sd.SessionKey
                      AND ms.CompanyID = @companyId
                  )
                )
            ) THEN 1 ELSE 0 END AS DimStagingExists;
        `);
      if (sageCheck.recordset[0].SageVoucherExists ||
          sageCheck.recordset[0].DimStagingExists) {
        throw makeInvoiceIntakeError(409, 'SAGE_STATE_REQUIRES_REVIEW',
          'Sage voucher or DIM staging records may exist. Automatic replacement prohibited.', {
            existingStagingId: existing.QuadientInvoiceStagingID,
            processingStatus: previousStatus
          });
      }

      stagingId = existing.QuadientInvoiceStagingID;

      // Archive both the exact original payload and the normalized staged
      // lines BEFORE modifying either. All changes roll back together.
      await new sql.Request(transaction)
        .input('stagingId', sql.Int, stagingId)
        .input('previousType', sql.NVarChar(20), existing.InvoiceType)
        .input('previousStatus', sql.NVarChar(50), previousStatus)
        .input('previousMessage', sql.NVarChar(sql.MAX), existing.ProcessingMessage)
        .input('previousPayload', sql.NVarChar(sql.MAX), existing.RawPayload)
        .input('replacementPayload', sql.NVarChar(sql.MAX), rawPayloadJson)
        .query(`
          INSERT INTO dbo.QuadientInvoiceResubmissionHistory
            (QuadientInvoiceStagingID, PreviousInvoiceType,
             PreviousProcessingStatus, PreviousProcessingMessage,
             PreviousRawPayload, PreviousStagedLinesJson, ReplacementRawPayload)
          SELECT @stagingId, @previousType, @previousStatus,
                 @previousMessage, @previousPayload,
                 (SELECT l.* FROM dbo.QuadientInvoiceLineStaging l
                  WHERE l.QuadientInvoiceStagingID = @stagingId
                  ORDER BY l.LineNumber, l.QuadientInvoiceLineStagingID
                  FOR JSON PATH, INCLUDE_NULL_VALUES),
                 @replacementPayload;
        `);

      const updated = await new sql.Request(transaction)
        .input('stagingId', sql.Int, stagingId)
        .input('vendKey', sql.Int, sageVendorKey)
        .input('invoiceDate', sql.Date, payload.invoiceDate)
        .input('exportDate', sql.Date, payload.exportDate || null)
        .input('dueDate', sql.Date, payload.dueDate)
        .input('memo', sql.NVarChar(sql.MAX), cleanString(payload.memo))
        .input('beanworksInvoiceUrl', sql.NVarChar(500), cleanString(payload.beanworksInvoiceUrl))
        .input('currency', sql.NVarChar(10), cleanString(payload.currency))
        .input('totalAmount', sql.Decimal(19, 4), payload.totalAmount)
        .input('rawPayload', sql.NVarChar(sql.MAX), rawPayloadJson)
        .input('invoiceType', sql.NVarChar(20), invoiceType)
        .input('processingStatus', sql.NVarChar(30), processingStatus)
        .query(`
          UPDATE dbo.QuadientInvoiceStaging
          SET VendKey = @vendKey,
              InvoiceDate = @invoiceDate,
              ExportDate = COALESCE(@exportDate, CAST(GETDATE() AS date)),
              DueDate = @dueDate,
              Memo = @memo,
              BeanworksInvoiceURL = @beanworksInvoiceUrl,
              Currency = @currency,
              TotalAmount = @totalAmount,
              RawPayload = @rawPayload,
              InvoiceType = @invoiceType,
              ProcessingStatus = @processingStatus,
              ProcessingMessage = NULL,
              ProcessedAt = NULL,
              SageImportSessionKey = NULL,
              SageVoucherKey = NULL
          OUTPUT INSERTED.ExportDate AS exportDate
          WHERE QuadientInvoiceStagingID = @stagingId
            AND ProcessingStatus = 'ThreeWayError'
            AND SageImportSessionKey IS NULL
            AND SageVoucherKey IS NULL;
        `);
      if (updated.recordset.length !== 1) {
        throw makeInvoiceIntakeError(409, 'INVOICE_STATE_CHANGED',
          'Original invoice status changed while receiving the correction.');
      }
      exportDate = updated.recordset[0].exportDate;

      await new sql.Request(transaction)
        .input('stagingId', sql.Int, stagingId)
        .query(`
          DELETE FROM dbo.QuadientInvoiceLineStaging
          WHERE QuadientInvoiceStagingID = @stagingId;
        `);
    } else {
      const headerResult = await new sql.Request(transaction)
        .input('invoiceNumber', sql.NVarChar(50), invoiceNumber)
        .input('vendKey', sql.Int, sageVendorKey)
        .input('vendorId', sql.NVarChar(50), sageVendorId)
        .input('companyId', sql.NVarChar(20), companyId)
        .input('invoiceDate', sql.Date, payload.invoiceDate)
        .input('exportDate', sql.Date, payload.exportDate || null)
        .input('dueDate', sql.Date, payload.dueDate)
        .input('memo', sql.NVarChar(sql.MAX), cleanString(payload.memo))
        .input('beanworksInvoiceUrl', sql.NVarChar(500), cleanString(payload.beanworksInvoiceUrl))
        .input('currency', sql.NVarChar(10), cleanString(payload.currency))
        .input('totalAmount', sql.Decimal(19, 4), payload.totalAmount)
        .input('rawPayload', sql.NVarChar(sql.MAX), rawPayloadJson)
        .input('invoiceType', sql.NVarChar(20), invoiceType)
        .input('processingStatus', sql.NVarChar(30), processingStatus)
        .query(`
          INSERT INTO dbo.QuadientInvoiceStaging (
            InvoiceType, InvoiceNumber, VendKey, VendorID, CompanyID,
            InvoiceDate, ExportDate, DueDate, Memo, BeanworksInvoiceURL,
            Currency, TotalAmount, RawPayload, ProcessingStatus
          )
          OUTPUT INSERTED.QuadientInvoiceStagingID AS stagingId,
                 INSERTED.ExportDate AS exportDate
          VALUES (
            @invoiceType, @invoiceNumber, @vendKey, @vendorId, @companyId,
            @invoiceDate, COALESCE(@exportDate, CAST(GETDATE() AS date)),
            @dueDate, @memo, @beanworksInvoiceUrl, @currency,
            @totalAmount, @rawPayload, @processingStatus
          );
        `);
      stagingId = headerResult.recordset[0].stagingId;
      exportDate = headerResult.recordset[0].exportDate;
    }

      for (const line of payload.lines) {
        const lineRequest = new sql.Request(transaction);
        const lineType = normalizeInvoiceLineType(line);
        // Never fabricate or inherit a description for an additional charge.
        // Intake validation rejects missing descriptions before we reach this point.
        const lineDescription = lineType === 'ADDITIONAL_CHARGE'
          ? String(line.description ?? '').trim()
          : (String(line.description || '').trim()
              || String(payload.memo || '').trim()
              || `${line.lineType || 'Invoice line'} for invoice ${payload.invoiceNumber}`);

        await lineRequest
          .input('stagingId', sql.Int, stagingId)
          .input('lineType', sql.NVarChar(30), lineType)
          .input('lineNumber', sql.Int, line.lineNumber ?? null)
          .input('itemKey', sql.Int, line.itemKey ?? null)
          .input('itemId', sql.NVarChar(100), cleanString(line.itemId))
          .input('unitCost', sql.Decimal(19, 5), line.unitCost ?? null)
          .input('quantity', sql.Decimal(19, 4), line.quantity ?? null)
          .input('unitMeasure', sql.NVarChar(20), cleanString(line.unitMeasure))
          //.input('unitMeasKey', sql.Int, line.unitMeasKey ?? null)
          .input('lineAmount', sql.Decimal(19, 4), line.lineAmount)
          .input('poKey', sql.Int, line.poKey ?? null)
          .input('poNumber', sql.NVarChar(50), cleanString(line.poNumber))
          .input('poLineKey', sql.Int, line.poLineKey ?? null)
          .input('poLineNumber', sql.Int, line.poLineNumber ?? null)
          .input('rcvrLineKey', sql.Int, line.rcvrLineKey ?? null)
          .input('description', sql.NVarChar(sql.MAX), cleanString(lineDescription))
          .input('sTaxClassKey', sql.Int, line.sTaxClassKey ?? null)
          .input('department', sql.NVarChar(50), cleanString(line.department))
          .input('costCenter', sql.NVarChar(50), cleanString(line.costCenter))
          .input('glAccountKey', sql.Int, line.glAccountKey ?? null)
          .input('glAccountNumber', sql.NVarChar(50), cleanString(line.glAccountNumber))
          .input('glAccountDescription', sql.NVarChar(255), cleanString(line.glAccountDescription))
          .input('quantityOrdered', sql.Decimal(19, 4), line.quantityOrdered ?? null)
          .input('quantityReceived', sql.Decimal(19, 4), line.quantityReceived ?? null)
          .input('quantityInvoiced', sql.Decimal(19, 4), line.quantityInvoiced ?? null)
          .input('quantityOpenToReceive', sql.Decimal(19, 4), line.quantityOpenToReceive ?? null)
          .input('quantityReturnedForCredit', sql.Decimal(19, 4), line.quantityReturnedForCredit ?? null)
          .input('quantityReturnedForReplacement', sql.Decimal(19, 4), line.quantityReturnedForReplacement ?? null)
          .query(`
            INSERT INTO dbo.QuadientInvoiceLineStaging (
                QuadientInvoiceStagingID,
                LineType,
                LineNumber,
                ItemKey,
                ItemID,
                UnitCost,
                Quantity,
                UnitMeasure,
                LineAmount,
                POKey,
                PONumber,
                POLineKey,
                POLineNumber,
                RcvrLineKey,
                Description,
                STaxClassKey,
                Department,
                CostCenter,
                GLAcctKey,
                GLAccountNumber,
                GLAccountDescription,
                QuantityOrdered,
                QuantityReceived,
                QuantityInvoiced,
                QuantityOpenToReceive,
                QuantityReturnedForCredit,
                QuantityReturnedForReplacement
            )
            VALUES (
                @stagingId,
                @lineType,
                @lineNumber,
                @itemKey,
                @itemId,
                @unitCost,
                @quantity,
                @unitMeasure,
                @lineAmount,
                @poKey,
                @poNumber,
                @poLineKey,
                @poLineNumber,
                @rcvrLineKey,
                @description,
                @sTaxClassKey,
                @department,
                @costCenter,
                @glAccountKey,
                @glAccountNumber,
                @glAccountDescription,
                @quantityOrdered,
                @quantityReceived,
                @quantityInvoiced,
                @quantityOpenToReceive,
                @quantityReturnedForCredit,
                @quantityReturnedForReplacement
            );
          `);
      }

    await transaction.commit();
    transactionStarted = false;

    writeLog('quadient-invoice.log', existing
      ? 'CORRECTED_INVOICE_ACCEPTED' : 'INVOICE_STAGED', {
        stagingId,
        invoiceNumber: payload.invoiceNumber,
        vendorKey: sageVendorKey,
        vendorId: sageVendorId,
        companyId: payload.companyId || null,
        lineCount: payload.lines.length
      });

      /*
        Respond to Quadient once we have safely accepted/stored the invoice.
        Sage import is an internal AP process and should not make the Quadient
        upload fail.
      */
      res.status(existing ? 202 : 201).json({
        status: existing ? 'accepted_for_reprocessing' : 'received',
        ...(existing ? { previousStatus } : {}),
        processingStatus: processingStatus,
        stagingId,
        invoiceNumber: payload.invoiceNumber,
        vendorKey: sageVendorKey,
        vendorId: sageVendorId,
        exportDate,
        lineCount: payload.lines.length
      });

      if (invoiceType === 'PO_MATCHED') {
        writeLog('quadient-invoice.log', 'THREE_WAY_INVOICE_READY', {
          stagingId,
          invoiceNumber: payload.invoiceNumber,
          companyId: payload.companyId || null,
          vendorId: sageVendorId,
          vendorKey: sageVendorKey,
          invoiceType,
          processingStatus
        });
      } else {
        writeLog('quadient-invoice.log', 'INVOICE_READY_FOR_BATCH_IMPORT', {
          stagingId,
          invoiceNumber: payload.invoiceNumber,
          companyId: payload.companyId || null,
          vendorId: sageVendorId,
          vendorKey: sageVendorKey
        });
      }

      /*
        Start Sage import after responding to Quadient.
        Errors are logged and emailed to AP, not returned to Quadient.
      */
      // setImmediate(() => {
      //   processQuadientInvoiceToSageImport({
      //     stagingId,
      //     payload
      //   }).catch(err => {
      //     writeLog('quadient-invoice.log', 'SAGE_IMPORT_BACKGROUND_UNHANDLED_ERROR', {
      //       stagingId,
      //       invoiceNumber: payload?.invoiceNumber || null,
      //       message: err.message,
      //       stack: err.stack
      //     });
      //   });
      // });

      return;
  } catch (err) {
    if (transactionStarted) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        writeLog('quadient-invoice.log', 'INVOICE_RECEIVE_ROLLBACK_FAILED', {
          message: rollbackErr.message
        });
      }
    }

    writeLog('quadient-invoice.log', 'INVOICE_RECEIVE_FAILED', {
      errorCode: err.errorCode || 'INVOICE_RECEIVE_FAILED',
      message: err.message,
      invoiceNumber: payload?.invoiceNumber || null,
      companyId: payload?.companyId || null,
      vendorId: sageVendorId
    });

    return res.status(err.statusCode || 500).json({
      error: err.errorCode || 'INVOICE_RECEIVE_FAILED',
      message: err.message,
      ...(err.extra || {})
    });
  }
});

function getPaging(query) {
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(query.pageSize, 10) || 100, 1), 500);
  const offset = (page - 1) * pageSize;
  return { page, pageSize, offset };
}