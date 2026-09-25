const { Student, Setting, mongoose } = require('../database/db');
const https = require('https');
const http = require('http');
const cloudinary = require('cloudinary').v2;
const fs = require('fs');
const path = require('path');

// Configure Cloudinary if environment variables are set and populated (trimmed and placeholder validation)
const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();

const isPlaceholder = (val) => {
  const v = val.toLowerCase();
  return (
    v === 'none' ||
    v.includes('your_') ||
    v.includes('placeholder') ||
    v.includes('change_me') ||
    /^[xX]+$/.test(v)
  );
};

const isCloudinaryConfigured = !!(
  cloudName && !isPlaceholder(cloudName) &&
  apiKey && !isPlaceholder(apiKey) &&
  apiSecret && !isPlaceholder(apiSecret)
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret
  });
}

// Helper to fetch JSON from third-party URL
const fetchJSON = (url) => {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', (err) => {
      reject(err);
    });
  });
};

// Helper to validate email
const validateEmail = (email) => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
};

// Helper to validate Indian/General 10-digit mobile number
const validateMobile = (mobile) => {
  const mobileRegex = /^\d{10}$/;
  return mobileRegex.test(mobile);
};

// Helper to validate and normalize MAC Address
const validateAndNormalizeMAC = (mac) => {
  const cleaned = mac.replace(/[:.-]/g, '').toUpperCase().trim();
  const hexRegex = /^[0-9A-F]{12}$/;
  if (!hexRegex.test(cleaned)) {
    return null;
  }
  const formatted = cleaned.match(/.{1,2}/g).join(':');
  return formatted;
};

// Simple HTML escaping helper for XSS prevention
const sanitizeInput = (str) => {
  if (typeof str !== 'string') return '';
  return str
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
};

// Simple URL sanitization helper (keeps slashes intact)
const sanitizeUrl = (str) => {
  if (typeof str !== 'string') return '';
  return str.trim().replace(/[<>'"\s]/g, '');
};

// Helper to generate unique human-readable payment identifier (e.g. PN-PAY-7K3X9A)
const generatePaymentId = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let rand = '';
  for (let i = 0; i < 6; i++) {
    rand += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `PN-PAY-${rand}`;
};

// Helper to map Mongoose doc to plain JS object with 'id' property (unescapes urls if needed)
const mapStudentDoc = (doc) => {
  let screenshot = doc.screenshot_url || '';
  if (typeof screenshot === 'string') {
    screenshot = screenshot.replace(/&#x2F;/g, '/');
  }
  const hostelId = doc.hostel_id || 'mahima';
  return {
    id: doc._id.toString(),
    name: doc.name,
    mobile: doc.mobile,
    email: doc.email,
    hostel_id: hostelId,
    hostel_name: hostelId === 'mahima' ? 'Mahima Chatrabash (New Hostel)' : 'Kapilash Chatrabash (Old Hostel)',
    college_roll_no: doc.college_roll_no || '',
    room_number: doc.room_number,
    room_type: doc.room_type || '',
    mac_address: doc.mac_address,
    mac_address_2: doc.mac_address_2 || '',
    mac_address_3: doc.mac_address_3 || '',
    mac_address_4: doc.mac_address_4 || '',
    payment_id: doc.payment_id || `PN-PAY-${doc._id.toString().slice(-6).toUpperCase()}`,
    payment_amount: doc.payment_amount !== undefined ? doc.payment_amount : 180,
    payment_status: doc.payment_status || 'Unpaid',
    payment_rejection_reason: doc.payment_rejection_reason || '',
    payment_verified_at: doc.payment_verified_at || null,
    payment_verified_by: doc.payment_verified_by || '',
    pay_later_date: doc.pay_later_date || null,
    screenshot_url: screenshot,
    status: doc.status,
    created_at: doc.created_at,
    payment_method: doc.payment_method || 'O'
  };
};

// Helper to resolve and enforce hostel scope from user permissions and optional query/param
const resolveHostelScope = (req) => {
  const userAccess = (req.user && req.user.hostel_access) ? req.user.hostel_access : 'all';
  if (userAccess !== 'all') {
    // Restricted admin can ONLY access their assigned hostel
    return userAccess;
  }
  // Superadmin with 'all' can filter by query parameter
  const queryHostel = req.query.hostel || (req.body && req.body.hostel_id);
  if (queryHostel && ['mahima', 'kapilash'].includes(queryHostel)) {
    return queryHostel;
  }
  return 'all';
};

// Helper to check if admin is allowed to access/mutate a specific student record
const canAccessStudent = (req, student) => {
  const userAccess = (req.user && req.user.hostel_access) ? req.user.hostel_access : 'all';
  if (userAccess === 'all') return true;
  return (student.hostel_id || 'mahima') === userAccess;
};

// Helper to sort students: Room Type (A then B) and Room Number (Ascending)
const sortStudentsArray = (arr) => {
  return arr.sort((a, b) => {
    // 1. Sort by room_type (A < B)
    if (a.room_type !== b.room_type) {
      return a.room_type.localeCompare(b.room_type);
    }
    // 2. Sort by room_number ascending
    const roomA = parseInt(a.room_number, 10);
    const roomB = parseInt(b.room_number, 10);
    if (!isNaN(roomA) && !isNaN(roomB)) {
      if (roomA !== roomB) return roomA - roomB;
    }
    return a.room_number.localeCompare(b.room_number);
  });
};

exports.registerStudent = async (req, res) => {
  const { name, mobile, email, hostel_id, room_number, room_type, college_roll_no, mac_address, screenshot_url, payment_method } = req.body;
  const cleanPaymentMethod = payment_method === 'C' ? 'C' : 'O';

  // Sanitize
  const cleanName = sanitizeInput(name);
  const cleanEmail = sanitizeInput(email);
  const cleanHostelId = sanitizeInput(hostel_id || '').toLowerCase();
  const cleanRoomNumber = sanitizeInput(room_number);
  const cleanRoomType = sanitizeInput(room_type || '').toUpperCase();
  const cleanCollegeRollNo = sanitizeInput(college_roll_no || '').trim().toUpperCase();
  const cleanMac = sanitizeInput(mac_address);

  // Wisely clean mobile: remove whitespace/hyphens, strip +91/91, remove leading 0
  let rawMobile = sanitizeInput(mobile || '').replace(/[\s\-()]/g, '');
  if (rawMobile.startsWith('+91')) rawMobile = rawMobile.substring(3);
  else if (rawMobile.length === 12 && rawMobile.startsWith('91')) rawMobile = rawMobile.substring(2);
  if (rawMobile.startsWith('0')) rawMobile = rawMobile.replace(/^0+/, '');
  const cleanMobile = rawMobile;

  // Validations
  if (!cleanHostelId || !['mahima', 'kapilash'].includes(cleanHostelId)) {
    return res.status(400).json({ message: 'A valid hostel (Mahima Chatrabash or Kapilash Chatrabash) is required.' });
  }

  if (!cleanName || !cleanMobile || !cleanEmail || !cleanRoomNumber || !cleanMac || (cleanPaymentMethod === 'O' && !screenshot_url)) {
    return res.status(400).json({ message: 'All required fields and payment screenshot must be provided.' });
  }

  if (cleanName.length < 2) {
    return res.status(400).json({ message: 'Name must be at least 2 characters.' });
  }

  if (!validateMobile(cleanMobile)) {
    return res.status(400).json({ message: 'Mobile number must be a valid 10-digit number.' });
  }

  if (!validateEmail(cleanEmail)) {
    return res.status(400).json({ message: 'Invalid email address format.' });
  }

  // Hostel specific validations:
  // Kapilash Chatrabash requires College Roll No and DOES NOT ask for room_type
  if (cleanHostelId === 'kapilash') {
    if (!cleanCollegeRollNo) {
      return res.status(400).json({ message: 'College Roll Number is required for Kapilash Chatrabash.' });
    }
    if (!/^[A-Z0-9()\-/.]{4,20}$/.test(cleanCollegeRollNo)) {
      return res.status(400).json({ message: 'Invalid College Roll Number format. Example: BS24-033, BA23-029, BS(P)25-020, BS26002.' });
    }
  } else {
    // Mahima Chatrabash requires room_type A or B
    if (cleanRoomType !== 'A' && cleanRoomType !== 'B') {
      return res.status(400).json({ message: 'Room type must be A or B for Mahima Chatrabash.' });
    }
  }

  const normalizedMac = validateAndNormalizeMAC(cleanMac);
  if (!normalizedMac) {
    return res.status(400).json({ message: 'Invalid MAC address format. Example: AA:BB:CC:DD:EE:FF' });
  }

  try {
    // Check for duplicate active registrations (MAC, Email, Mobile, or College Roll No) across the system
    const duplicateConditions = [
      { mac_address: normalizedMac },
      { mac_address_2: normalizedMac },
      { mac_address_3: normalizedMac },
      { mac_address_4: normalizedMac },
      { email: cleanEmail },
      { mobile: cleanMobile }
    ];

    if (cleanCollegeRollNo) {
      duplicateConditions.push({ college_roll_no: cleanCollegeRollNo });
    }

    const duplicate = await Student.findOne({
      status: { $in: ['Pending', 'Accepted'] },
      $or: duplicateConditions
    });

    if (duplicate) {
      let field = '';
      if (duplicate.mac_address === normalizedMac ||
          duplicate.mac_address_2 === normalizedMac ||
          duplicate.mac_address_3 === normalizedMac ||
          duplicate.mac_address_4 === normalizedMac) {
        field = 'MAC address';
      }
      else if (duplicate.email === cleanEmail) field = 'Email address';
      else if (duplicate.mobile === cleanMobile) field = 'Mobile number';
      else if (duplicate.college_roll_no && duplicate.college_roll_no === cleanCollegeRollNo) field = 'College Roll Number';

      return res.status(400).json({ 
        message: `A student with this ${field} is already registered and is currently ${duplicate.status}.` 
      });
    }

    // Resolve payment amount from settings/env
    let paymentAmount = 180;
    try {
      const paySetting = await Setting.findOne({ key: 'payment_config' });
      if (paySetting && paySetting.value && paySetting.value.amount) {
        paymentAmount = Number(paySetting.value.amount);
      } else if (process.env.PRIMENET_PAYMENT_AMOUNT) {
        paymentAmount = Number(process.env.PRIMENET_PAYMENT_AMOUNT);
      }
    } catch (e) {
      paymentAmount = 180;
    }

    const paymentId = generatePaymentId();
    const initialPaymentStatus = cleanPaymentMethod === 'O' 
      ? (screenshot_url ? 'PENDING_VERIFICATION' : 'Unpaid') 
      : 'Unpaid';

    const student = new Student({
      name: cleanName,
      mobile: cleanMobile,
      email: cleanEmail,
      hostel_id: cleanHostelId,
      room_number: cleanRoomNumber,
      room_type: cleanHostelId === 'kapilash' ? '' : cleanRoomType,
      college_roll_no: cleanHostelId === 'kapilash' ? cleanCollegeRollNo : '',
      mac_address: normalizedMac,
      screenshot_url: cleanPaymentMethod === 'O' ? sanitizeUrl(screenshot_url) : '',
      payment_method: cleanPaymentMethod,
      payment_id: paymentId,
      payment_amount: paymentAmount,
      payment_status: initialPaymentStatus,
      status: 'Pending'
    });

    await student.save();

    // Check if pending approvals exceed 8
    try {
      const pendingCount = await Student.countDocuments({ status: 'Pending' });
      if (pendingCount > 8) {
        // Fetch admin email from settings
        const contactSetting = await Setting.findOne({ key: 'contact_info' });
        const adminEmail = contactSetting && contactSetting.value && contactSetting.value.email 
          ? contactSetting.value.email 
          : 'support@primenet.local';

        // Trigger alert asynchronously (non-blocking)
        const emailService = require('../utils/emailService');
        emailService.sendAdminAlertEmail(pendingCount, adminEmail).catch(e => {
          console.error('[Email Alert Error]', e.message);
        });
      }
    } catch (countErr) {
      console.error('[Pending Count Check Error]', countErr.message);
    }

    // Trigger registration email asynchronously (non-blocking)
    const emailService = require('../utils/emailService');
    emailService.sendStudentRegistrationEmail(student).catch(e => {
      console.error('[Registration Email Error]', e.message);
    });

    return res.status(201).json({
      message: initialPaymentStatus === 'PENDING_VERIFICATION'
        ? `Registration & payment submitted! Your Payment ID is ${paymentId}. Waiting for manual admin verification.`
        : 'Registration submitted successfully. Waiting for admin approval. A confirmation email has been sent to your inbox.',
      studentId: student._id,
      payment_id: paymentId,
      payment_status: initialPaymentStatus,
      payment_amount: paymentAmount
    });
  } catch (err) {
    console.error('Error inserting student registration:', err.message);
    return res.status(500).json({ message: 'Failed to submit registration. Please try again.' });
  }
};

// 2. Get all students (Admin only - scoped by hostel permission)
exports.getAllStudents = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    const filter = scope !== 'all' ? { hostel_id: scope } : {};
    const students = await Student.find(filter);
    const mapped = students.map(mapStudentDoc);
    const sorted = sortStudentsArray(mapped);
    return res.status(200).json(sorted);
  } catch (err) {
    console.error('Error fetching students:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve students.' });
  }
};

// 3. Update Status (Admin only)
exports.updateStatus = async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!status || !['Pending', 'Accepted', 'Rejected'].includes(status)) {
    return res.status(400).json({ message: 'Invalid status. Must be Pending, Accepted, or Rejected.' });
  }

  try {
    // 1. Fetch current student record
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to manage students or MACs in this hostel.' 
      });
    }

    const wasAccepted = student.status === 'Accepted';

    // 2. Perform update
    student.status = status;
    await student.save();

    // 3. If transitioning to Accepted, trigger confirmation email
    if (!wasAccepted && status === 'Accepted') {
      const emailService = require('../utils/emailService');
      emailService.sendStudentApprovalEmail(student).catch(e => {
        console.error('[Approval Email Error]', e.message);
      });
    }

    return res.status(200).json({ message: `Student status updated to ${status} successfully.` });
  } catch (err) {
    console.error('Error updating status:', err.message);
    return res.status(500).json({ message: 'Failed to update student status.' });
  }
};

// 3b. Update Payment Status (Admin only)
exports.updatePaymentStatus = async (req, res) => {
  const { id } = req.params;
  const { payment_status } = req.body;

  if (!payment_status || !['Paid', 'Unpaid', 'Partially Paid'].includes(payment_status)) {
    return res.status(400).json({ message: 'Invalid payment status. Must be Paid, Unpaid, or Partially Paid.' });
  }

  try {
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to manage students in this hostel.' 
      });
    }

    student.payment_status = payment_status;
    await student.save();

    return res.status(200).json({ message: `Student payment status updated to ${payment_status} successfully.` });
  } catch (err) {
    console.error('Error updating payment status:', err.message);
    return res.status(500).json({ message: 'Failed to update student payment status.' });
  }
};

// 4. Edit Student Registration (Admin only)
exports.editStudent = async (req, res) => {
  const { id } = req.params;
  const { name, mobile, email, room_number, room_type, college_roll_no, mac_address, mac_address_2, mac_address_3, mac_address_4, payment_status, pay_later_date, status, screenshot_url, payment_method } = req.body;

  // Sanitize
  const cleanName = sanitizeInput(name);
  const cleanEmail = sanitizeInput(email);
  const cleanRoomNumber = sanitizeInput(room_number);
  const cleanRoomType = room_type ? sanitizeInput(room_type).toUpperCase() : '';
  const cleanCollegeRollNo = college_roll_no !== undefined ? sanitizeInput(college_roll_no).trim().toUpperCase() : '';
  const cleanMac = sanitizeInput(mac_address);
  const cleanMac2 = mac_address_2 ? sanitizeInput(mac_address_2) : '';
  const cleanMac3 = mac_address_3 ? sanitizeInput(mac_address_3) : '';
  const cleanMac4 = mac_address_4 ? sanitizeInput(mac_address_4) : '';
  const cleanPaymentStatus = payment_status ? sanitizeInput(payment_status) : 'Unpaid';
  const cleanPayLaterDate = pay_later_date ? sanitizeInput(pay_later_date) : '';
  const cleanStatus = sanitizeInput(status);
  const cleanPaymentMethod = payment_method === 'C' ? 'C' : 'O';

  // Wisely clean mobile: remove whitespace/hyphens, strip +91/91, remove leading 0
  let rawMobile = sanitizeInput(mobile || '').replace(/[\s\-()]/g, '');
  if (rawMobile.startsWith('+91')) rawMobile = rawMobile.substring(3);
  else if (rawMobile.length === 12 && rawMobile.startsWith('91')) rawMobile = rawMobile.substring(2);
  if (rawMobile.startsWith('0')) rawMobile = rawMobile.replace(/^0+/, '');
  const cleanMobile = rawMobile;

  // Validate
  if (!cleanName || !cleanMobile || !cleanEmail || !cleanRoomNumber || !cleanMac || !cleanStatus) {
    return res.status(400).json({ message: 'All required fields must be filled.' });
  }

  if (cleanName.length < 2) {
    return res.status(400).json({ message: 'Name must be at least 2 characters.' });
  }

  if (!validateMobile(cleanMobile)) {
    return res.status(400).json({ message: 'Mobile number must be a valid 10-digit number.' });
  }

  if (!validateEmail(cleanEmail)) {
    return res.status(400).json({ message: 'Invalid email address format.' });
  }

  const normalizedMac = validateAndNormalizeMAC(cleanMac);
  if (!normalizedMac) {
    return res.status(400).json({ message: 'Invalid MAC address format.' });
  }

  let normalizedMac2 = '';
  if (cleanMac2) {
    normalizedMac2 = validateAndNormalizeMAC(cleanMac2);
    if (!normalizedMac2) {
      return res.status(400).json({ message: 'Invalid MAC address 2 format.' });
    }
  }

  let normalizedMac3 = '';
  if (cleanMac3) {
    normalizedMac3 = validateAndNormalizeMAC(cleanMac3);
    if (!normalizedMac3) {
      return res.status(400).json({ message: 'Invalid MAC address 3 format.' });
    }
  }

  let normalizedMac4 = '';
  if (cleanMac4) {
    normalizedMac4 = validateAndNormalizeMAC(cleanMac4);
    if (!normalizedMac4) {
      return res.status(400).json({ message: 'Invalid MAC address 4 format.' });
    }
  }

  if (!['Paid', 'Unpaid', 'Partially Paid'].includes(cleanPaymentStatus)) {
    return res.status(400).json({ message: 'Invalid payment status. Must be Paid, Unpaid, or Partially Paid.' });
  }

  if (!['Pending', 'Accepted', 'Rejected'].includes(cleanStatus)) {
    return res.status(400).json({ message: 'Invalid status. Must be Pending, Accepted, or Rejected.' });
  }

  try {
    // 1. Fetch current student record first to inspect hostel and check permissions
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to edit students in this hostel.' 
      });
    }

    let targetHostel = student.hostel_id || 'mahima';
    if (req.body.hostel_id) {
      const cleanHostelId = sanitizeInput(req.body.hostel_id).toLowerCase();
      if (['mahima', 'kapilash'].includes(cleanHostelId)) {
        if (cleanHostelId !== student.hostel_id) {
          if (req.user.hostel_access !== 'all') {
            return res.status(403).json({ message: 'Forbidden: Only global administrators can transfer students between hostels.' });
          }
          targetHostel = cleanHostelId;
        }
      }
    }

    // Hostel-specific field validations
    if (targetHostel === 'kapilash') {
      if (!cleanCollegeRollNo) {
        return res.status(400).json({ message: 'College Roll Number is required for Kapilash Chatrabash.' });
      }
      if (!/^[A-Z0-9()\-/.]{4,20}$/.test(cleanCollegeRollNo)) {
        return res.status(400).json({ message: 'Invalid College Roll Number format. Example: BS24-033, BA23-029.' });
      }
    } else {
      if (cleanRoomType !== 'A' && cleanRoomType !== 'B') {
        return res.status(400).json({ message: 'Room type must be A or B for Mahima Chatrabash.' });
      }
    }

    // Check duplicate MAC, Email, Mobile, or College Roll No for other active registrations
    const activeMacs = [normalizedMac];
    if (normalizedMac2) activeMacs.push(normalizedMac2);
    if (normalizedMac3) activeMacs.push(normalizedMac3);
    if (normalizedMac4) activeMacs.push(normalizedMac4);

    const duplicateOrConditions = [
      { mac_address: { $in: activeMacs } },
      { mac_address_2: { $in: activeMacs } },
      { mac_address_3: { $in: activeMacs } },
      { mac_address_4: { $in: activeMacs } },
      { email: cleanEmail },
      { mobile: cleanMobile }
    ];

    if (targetHostel === 'kapilash' && cleanCollegeRollNo) {
      duplicateOrConditions.push({ college_roll_no: cleanCollegeRollNo });
    }

    const duplicate = await Student.findOne({
      status: { $in: ['Pending', 'Accepted'] },
      _id: { $ne: id },
      $or: duplicateOrConditions
    });

    if (duplicate) {
      let field = '';
      if (activeMacs.includes(duplicate.mac_address) ||
          (duplicate.mac_address_2 && activeMacs.includes(duplicate.mac_address_2)) ||
          (duplicate.mac_address_3 && activeMacs.includes(duplicate.mac_address_3)) ||
          (duplicate.mac_address_4 && activeMacs.includes(duplicate.mac_address_4))) {
        field = 'MAC address';
      }
      else if (duplicate.email === cleanEmail) field = 'Email address';
      else if (duplicate.mobile === cleanMobile) field = 'Mobile number';
      else if (duplicate.college_roll_no && duplicate.college_roll_no === cleanCollegeRollNo) field = 'College Roll Number';

      return res.status(400).json({ 
        message: `This ${field} is already registered to another active user.` 
      });
    }

    const wasAccepted = student.status === 'Accepted';

    // 2. Update fields
    student.name = cleanName;
    student.mobile = cleanMobile;
    student.email = cleanEmail;
    student.hostel_id = targetHostel;
    student.room_number = cleanRoomNumber;
    student.room_type = targetHostel === 'kapilash' ? '' : cleanRoomType;
    student.college_roll_no = targetHostel === 'kapilash' ? cleanCollegeRollNo : '';
    student.mac_address = normalizedMac;
    student.mac_address_2 = normalizedMac2;
    student.mac_address_3 = normalizedMac3;
    student.mac_address_4 = normalizedMac4;
    student.payment_status = cleanPaymentStatus;
    student.pay_later_date = cleanPayLaterDate ? new Date(cleanPayLaterDate) : null;
    student.status = cleanStatus;
    student.payment_method = cleanPaymentMethod;

    if (screenshot_url !== undefined) {
      student.screenshot_url = cleanPaymentMethod === 'O' ? sanitizeUrl(screenshot_url) : '';
    }

    await student.save();

    // 3. If transitioning to Accepted, trigger confirmation email
    if (!wasAccepted && cleanStatus === 'Accepted') {
      const emailService = require('../utils/emailService');
      emailService.sendStudentApprovalEmail(student).catch(e => {
        console.error('[Approval Email Error]', e.message);
      });
    }

    return res.status(200).json({ message: 'Student registration updated successfully.' });
  } catch (err) {
    console.error('Error updating student registration:', err.message);
    return res.status(500).json({ message: 'Failed to update student registration.' });
  }
};

// Helper to extract Cloudinary details from URL
const extractCloudinaryDetails = (url) => {
  if (!url || typeof url !== 'string') return null;
  if (!url.includes('cloudinary.com')) return null;

  try {
    const parts = url.split('/upload/');
    if (parts.length < 2) return null;

    // Extract resource type (e.g. image, raw, video)
    const leftSide = parts[0].split('/');
    const resourceType = leftSide[leftSide.length - 1] || 'image';

    // Extract public ID
    let pathPart = parts[1];
    pathPart = pathPart.replace(/^v\d+\//, '');

    const lastDotIdx = pathPart.lastIndexOf('.');
    if (lastDotIdx !== -1) {
      pathPart = pathPart.substring(0, lastDotIdx);
    }

    return {
      publicId: decodeURIComponent(pathPart),
      resourceType: resourceType
    };
  } catch (e) {
    console.error('Error extracting Cloudinary details:', e);
  }
  return null;
};

// Helper to destroy Cloudinary asset
const deleteFromCloudinary = (publicId, resourceType) => {
  return new Promise((resolve, reject) => {
    cloudinary.uploader.destroy(publicId, { resource_type: resourceType }, (error, result) => {
      if (error) return reject(error);
      resolve(result);
    });
  });
};

// 5. Delete Student (Admin only)
exports.deleteStudent = async (req, res) => {
  const { id } = req.params;

  try {
    // 1. Find the student first to retrieve their screenshot URL
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to delete students in this hostel.' 
      });
    }

    // 2. If Cloudinary is configured and student has a screenshot, delete it
    if (isCloudinaryConfigured && student.screenshot_url) {
      const details = extractCloudinaryDetails(student.screenshot_url);
      if (details) {
        try {
          const deleteResult = await deleteFromCloudinary(details.publicId, details.resourceType);
          console.log(`Successfully deleted Cloudinary asset (${details.publicId}):`, deleteResult);
        } catch (cloudinaryErr) {
          console.error(`Failed to delete Cloudinary asset (${details.publicId}):`, cloudinaryErr.message);
          // We continue deleting the database record even if Cloudinary deletion fails
        }
      }
    }

    // 3. Delete the student document from DB
    await Student.findByIdAndDelete(id);
    return res.status(200).json({ message: 'Student registration deleted successfully.' });
  } catch (err) {
    console.error('Error deleting student:', err.message);
    return res.status(500).json({ message: 'Failed to delete student registration.' });
  }
};

// 6. Get stats (Admin only - scoped by hostel permission)
exports.getStats = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    const filter = scope !== 'all' ? { hostel_id: scope } : {};
    const pendingFilter = { ...filter, status: 'Pending' };
    const acceptedFilter = { ...filter, status: 'Accepted' };
    const rejectedFilter = { ...filter, status: 'Rejected' };
    const roomAFilter = { ...filter, room_type: 'A' };
    const roomBFilter = { ...filter, room_type: 'B' };

    const [total, pending, accepted, rejected, roomTypeA, roomTypeB, recent, scopedStudents] = await Promise.all([
      Student.countDocuments(filter),
      Student.countDocuments(pendingFilter),
      Student.countDocuments(acceptedFilter),
      Student.countDocuments(rejectedFilter),
      Student.countDocuments(roomAFilter),
      Student.countDocuments(roomBFilter),
      Student.find(filter).sort({ _id: -1 }).limit(5),
      Student.find(filter, 'mac_address mac_address_2 mac_address_3 mac_address_4 status')
    ]);

    let totalMacs = 0;
    let activeMacs = 0;
    let blockedMacs = 0;

    scopedStudents.forEach(s => {
      const studentMacs = [s.mac_address, s.mac_address_2, s.mac_address_3, s.mac_address_4].filter(Boolean);
      totalMacs += studentMacs.length;
      if (s.status === 'Accepted') {
        activeMacs += studentMacs.length;
      } else if (s.status === 'Rejected') {
        blockedMacs += studentMacs.length;
      }
    });

    const mappedRecent = recent.map(mapStudentDoc);

    return res.status(200).json({
      hostel: scope,
      total,
      pending,
      accepted,
      rejected,
      roomTypeA,
      roomTypeB,
      totalMacs,
      activeMacs,
      blockedMacs,
      recentRegistrations: mappedRecent
    });
  } catch (err) {
    console.error('Error fetching statistics:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve statistics.' });
  }
};

// 7. Export accepted MAC list as TXT (Admin only - scoped by hostel)
exports.exportAcceptedMac = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    const filter = { status: 'Accepted' };
    if (scope !== 'all') {
      filter.hostel_id = scope;
    }

    const students = await Student.find(filter, 'mac_address mac_address_2 mac_address_3 mac_address_4');
    const macs = [];
    students.forEach(s => {
      if (s.mac_address) macs.push(s.mac_address);
      if (s.mac_address_2) macs.push(s.mac_address_2);
      if (s.mac_address_3) macs.push(s.mac_address_3);
      if (s.mac_address_4) macs.push(s.mac_address_4);
    });
    const macList = macs.join('\r\n');
    
    const filename = `accepted_macs_${scope}.txt`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'text/plain');
    return res.status(200).send(macList);
  } catch (err) {
    console.error('Error exporting MAC addresses:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve MAC list.' });
  }
};

// Extra: Export registrations as CSV (Admin only - scoped by hostel)
exports.exportCSV = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    const filter = scope !== 'all' ? { hostel_id: scope } : {};
    const students = await Student.find(filter);
    const mapped = students.map(mapStudentDoc);
    const sorted = sortStudentsArray(mapped);

    const headers = 'Hostel,Name,College Roll No,Mobile Number,Email,Room Number,Room Type,Payment Method,MAC Address,MAC Address 2,MAC Address 3,MAC Address 4,Payment Status,Status,Pay Later Date,Registration Date';
    const csvRows = sorted.map(r => {
      const escapeCsv = (val) => {
        if (val === null || val === undefined) return '';
        const stringVal = String(val);
        if (stringVal.includes(',') || stringVal.includes('"') || stringVal.includes('\n')) {
          return `"${stringVal.replace(/"/g, '""')}"`;
        }
        return stringVal;
      };
      return [
        escapeCsv(r.hostel_name),
        escapeCsv(r.name),
        escapeCsv(r.college_roll_no || 'N/A'),
        escapeCsv(r.mobile),
        escapeCsv(r.email),
        escapeCsv(r.room_number),
        escapeCsv(r.room_type || 'N/A'),
        escapeCsv(r.payment_method === 'C' ? 'Cash' : 'Online'),
        escapeCsv(r.mac_address),
        escapeCsv(r.mac_address_2),
        escapeCsv(r.mac_address_3),
        escapeCsv(r.mac_address_4),
        escapeCsv(r.payment_status),
        escapeCsv(r.status),
        escapeCsv(r.pay_later_date ? new Date(r.pay_later_date).toLocaleDateString() : ''),
        escapeCsv(r.created_at)
      ].join(',');
    });

    const csvContent = [headers, ...csvRows].join('\r\n');

    const filename = `primenet_users_${scope}.csv`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'text/csv');
    return res.status(200).send(csvContent);
  } catch (err) {
    console.error('Error generating CSV:', err.message);
    return res.status(500).json({ message: 'Failed to generate CSV file.' });
  }
};

// 8. Local LAN Speed Test Payload (5MB of zero bytes, public endpoint)
exports.getSpeedtestPayload = (req, res) => {
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  
  const bufferSize = 5 * 1024 * 1024; // 5 MB
  const buffer = Buffer.alloc(bufferSize);
  
  return res.status(200).send(buffer);
};

// 9. Get Speed Test Configuration (Public)
exports.getSpeedtestConfig = async (req, res) => {
  try {
    const setting = await Setting.findOne({ key: 'speed_test_enabled' });
    const enabled = setting ? setting.value === true : true;
    return res.status(200).json({ enabled });
  } catch (err) {
    console.error('Error fetching speedtest config:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve configuration.' });
  }
};

// 10. Update Speed Test Configuration (Admin only)
exports.updateSpeedtestConfig = async (req, res) => {
  const { enabled } = req.body;

  if (enabled === undefined || typeof enabled !== 'boolean') {
    return res.status(400).json({ message: 'Invalid payload. enabled must be a boolean.' });
  }

  try {
    const updated = await Setting.findOneAndUpdate(
      { key: 'speed_test_enabled' },
      { value: enabled },
      { new: true, upsert: true }
    );
    return res.status(200).json({ message: `Speed test ${enabled ? 'enabled' : 'disabled'} successfully.`, enabled: updated.value });
  } catch (err) {
    console.error('Error updating speedtest config:', err.message);
    return res.status(500).json({ message: 'Failed to update configuration.' });
  }
};

// 11. Get Contact Configuration (Public)
exports.getContactConfig = async (req, res) => {
  const defaultContact = {
    phone: '+91 98765 43210',
    email: 'support@primenet.local',
    address_line1: 'Hostel Block-C, Server Room',
    address_line2: 'Campus Ground, Pin 751024',
    instagram: 'https://instagram.com/primenet',
    facebook: 'https://facebook.com/primenet',
    youtube: 'https://youtube.com/primenet',
    qr_code_url: 'assets/payment_qr.png'
  };

  try {
    const setting = await Setting.findOne({ key: 'contact_info' });
    let contact = setting ? JSON.parse(JSON.stringify(setting.value)) : defaultContact;
    if (contact) {
      // Decode escaped HTML slashes
      if (typeof contact.qr_code_url === 'string') {
        contact.qr_code_url = contact.qr_code_url.replace(/&#x2F;/g, '/');
      }
      if (typeof contact.instagram === 'string') contact.instagram = contact.instagram.replace(/&#x2F;/g, '/');
      if (typeof contact.facebook === 'string') contact.facebook = contact.facebook.replace(/&#x2F;/g, '/');
      if (typeof contact.youtube === 'string') contact.youtube = contact.youtube.replace(/&#x2F;/g, '/');

      if (!contact.instagram) contact.instagram = 'https://instagram.com/primenet';
      if (!contact.facebook) contact.facebook = 'https://facebook.com/primenet';
      if (!contact.youtube) contact.youtube = 'https://youtube.com/primenet';
      if (!contact.qr_code_url) contact.qr_code_url = 'assets/payment_qr.png';
    }
    return res.status(200).json(contact);
  } catch (err) {
    console.error('Error fetching contact config:', err.message);
    return res.status(200).json(defaultContact);
  }
};

// 12. Update Contact Configuration (Admin only)
exports.updateContactConfig = async (req, res) => {
  const { phone, email, address_line1, address_line2, instagram, facebook, youtube, qr_code_url } = req.body;

  if (!phone || !email || !address_line1 || !address_line2) {
    return res.status(400).json({ message: 'All contact fields (phone, email, address_line1, address_line2) are required.' });
  }

  // Basic sanitization
  const cleanPhone = sanitizeInput(phone);
  const cleanEmail = sanitizeInput(email);
  const cleanAddress1 = sanitizeInput(address_line1);
  const cleanAddress2 = sanitizeInput(address_line2);
  const cleanInstagram = sanitizeUrl(instagram || '');
  const cleanFacebook = sanitizeUrl(facebook || '');
  const cleanYoutube = sanitizeUrl(youtube || '');
  const cleanQrCodeUrl = sanitizeUrl(qr_code_url || '/favicon.png');

  try {
    const updated = await Setting.findOneAndUpdate(
      { key: 'contact_info' },
      {
        value: {
          phone: cleanPhone,
          email: cleanEmail,
          address_line1: cleanAddress1,
          address_line2: cleanAddress2,
          instagram: cleanInstagram,
          facebook: cleanFacebook,
          youtube: cleanYoutube,
          qr_code_url: cleanQrCodeUrl
        }
      },
      { new: true, upsert: true }
    );
    return res.status(200).json({ message: 'Contact configuration updated successfully.', contact: updated.value });
  } catch (err) {
    console.error('Error updating contact config:', err.message);
    return res.status(500).json({ message: 'Failed to update contact configuration.' });
  }
};

// 12b. Get Email Configuration (Admin only)
exports.getEmailConfig = async (req, res) => {
  try {
    const setting = await Setting.findOne({ key: 'email_config' });
    const defaultEmail = {
      api_key: process.env.BREVO_API_KEY || '',
      sender_email: process.env.BREVO_SENDER_EMAIL || '',
      sender_name: process.env.BREVO_SENDER_NAME || 'PrimeNet Admin'
    };
    let config = setting ? JSON.parse(JSON.stringify(setting.value)) : defaultEmail;
    return res.status(200).json(config);
  } catch (err) {
    console.error('Error fetching email config:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve email configuration.' });
  }
};

// 12c. Update Email Configuration (Admin only)
exports.updateEmailConfig = async (req, res) => {
  const { api_key, sender_email, sender_name } = req.body;

  if (!sender_email || !sender_name) {
    return res.status(400).json({ message: 'Sender email and sender name are required.' });
  }

  const cleanApiKey = api_key ? sanitizeInput(api_key) : '';
  const cleanSenderEmail = sanitizeInput(sender_email);
  const cleanSenderName = sanitizeInput(sender_name);

  try {
    const updated = await Setting.findOneAndUpdate(
      { key: 'email_config' },
      {
        value: {
          api_key: cleanApiKey,
          sender_email: cleanSenderEmail,
          sender_name: cleanSenderName
        }
      },
      { new: true, upsert: true }
    );
    return res.status(200).json({ message: 'Email configuration updated successfully.', value: updated.value });
  } catch (err) {
    console.error('Error updating email config:', err.message);
    return res.status(500).json({ message: 'Failed to update email configuration.' });
  }
};

// 13. Detect client IP and ISP (Public)
exports.detectIP = async (req, res) => {
  let clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  
  // Strip IPv6-mapped IPv4 prefix if present
  if (clientIP && clientIP.startsWith('::ffff:')) {
    clientIP = clientIP.substring(7);
  }

  // Handle local loopback IP checks
  const isLocal = !clientIP || clientIP === '127.0.0.1' || clientIP === '::1' || clientIP.startsWith('192.168.') || clientIP.startsWith('10.') || clientIP.startsWith('172.');

  try {
    let url = 'http://ip-api.com/json/';
    if (!isLocal) {
      url = `http://ip-api.com/json/${clientIP}`;
    }

    const data = await fetchJSON(url);
    if (data && data.status === 'success') {
      return res.status(200).json({
        ip: data.query,
        isp: data.isp || data.org || 'Local ISP',
        country: data.country || 'India',
        city: data.city || 'Dhenkanal'
      });
    } else {
      throw new Error('IP lookup status not success');
    }
  } catch (err) {
    try {
      let url = 'https://ipapi.co/json/';
      if (!isLocal) {
        url = `https://ipapi.co/${clientIP}/json/`;
      }
      const data = await fetchJSON(url);
      return res.status(200).json({
        ip: data.ip || clientIP,
        isp: data.org || data.asn || 'Local ISP',
        country: data.country_name || 'India',
        city: data.city || 'Dhenkanal'
      });
    } catch (fallbackErr) {
      return res.status(200).json({
        ip: isLocal ? '127.0.0.1' : clientIP,
        isp: 'Local Broadband Connection',
        country: 'India',
        city: 'Dhenkanal'
      });
    }
  }
};

// Helper for promise-based upload_large
const uploadToCloudinaryLarge = (filePath, options) => {
  return new Promise((resolve, reject) => {
    cloudinary.uploader.upload_large(filePath, options, (error, result) => {
      if (error) return reject(error);
      resolve(result);
    });
  });
};

// 14. File Upload (Cloudinary with Local Storage Fallback)
exports.uploadFile = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file uploaded.' });
  }

  const tempFilePath = req.file.path;
  const originalExt = path.extname(req.file.originalname) || '.png';
  const localFileName = `screenshot_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${originalExt}`;
  const localUploadDir = path.join(__dirname, '../uploads');
  fs.mkdirSync(localUploadDir, { recursive: true });
  const localDestination = path.join(localUploadDir, localFileName);

  // If Cloudinary is configured, try Cloudinary first
  if (isCloudinaryConfigured) {
    try {
      const result = await uploadToCloudinaryLarge(tempFilePath, {
        folder: 'primenet',
        resource_type: 'auto'
      });
      if (fs.existsSync(tempFilePath)) {
        try { fs.unlinkSync(tempFilePath); } catch (e) {}
      }
      return res.status(200).json({ url: result.secure_url });
    } catch (err) {
      console.warn('Cloudinary upload failed, falling back to local storage:', err.message);
    }
  }

  // Graceful local storage fallback
  try {
    fs.copyFileSync(tempFilePath, localDestination);
    if (fs.existsSync(tempFilePath)) {
      try { fs.unlinkSync(tempFilePath); } catch (e) {}
    }
    const publicUrl = `/uploads/${localFileName}`;
    return res.status(200).json({ url: publicUrl });
  } catch (err) {
    console.error('Local file storage error:', err.message);
    if (fs.existsSync(tempFilePath)) {
      try { fs.unlinkSync(tempFilePath); } catch (e) {}
    }
    return res.status(500).json({ message: 'Failed to upload screenshot.' });
  }
};

// 15. Send Mail Broadcast (Admin only)
exports.sendMailBroadcast = async (req, res) => {
  const { recipients, subject, message } = req.body;

  if (!recipients || !subject || !message) {
    return res.status(400).json({ message: 'Recipients group, subject, and message are required.' });
  }

  if (!['All', 'Pending', 'Accepted', 'Rejected'].includes(recipients)) {
    return res.status(400).json({ message: 'Invalid recipient group selected.' });
  }

  try {
    const scope = resolveHostelScope(req);
    let query = {};
    if (scope !== 'all') {
      query.hostel_id = scope;
    }
    if (recipients !== 'All') {
      query.status = recipients;
    }

    const students = await Student.find(query);
    if (students.length === 0) {
      return res.status(404).json({ message: `No students found with registration status matching: ${recipients}` });
    }

    const emailService = require('../utils/emailService');
    let successCount = 0;
    let failCount = 0;

    for (const student of students) {
      try {
        const sent = await emailService.sendBroadcastEmail(student.email, student.name, subject, message);
        if (sent) {
          successCount++;
        } else {
          failCount++;
        }
      } catch (err) {
        console.error(`[Broadcast Error] Failed to send to ${student.email}:`, err.message);
        failCount++;
      }
    }

    return res.status(200).json({
      message: `Broadcast completed. Sent: ${successCount}, Failed: ${failCount}.`
    });
  } catch (err) {
    console.error('Mail broadcast error:', err.message);
    return res.status(500).json({ message: 'Failed to process mail broadcast.' });
  }
};

// 16. Send Single Student Mail (Admin only)
exports.sendSingleMail = async (req, res) => {
  const { id } = req.params;
  const { subject, message } = req.body;

  if (!subject || !message) {
    return res.status(400).json({ message: 'Subject and message are required.' });
  }

  try {
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to message students in this hostel.' 
      });
    }

    const emailService = require('../utils/emailService');
    const sent = await emailService.sendBroadcastEmail(student.email, student.name, subject, message);
    if (!sent) {
      return res.status(500).json({ message: 'Failed to send email to the student.' });
    }

    return res.status(200).json({ message: `Message sent successfully to ${student.name} (${student.email}).` });
  } catch (err) {
    console.error('Send single mail error:', err.message);
    return res.status(500).json({ message: 'Failed to send email to the student.' });
  }
};

// 17. Get Other MACs (Necessary & Guest) (Admin only - scoped by hostel)
exports.getOtherMacs = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    const key = scope !== 'all' ? `other_macs_${scope}` : 'other_macs';
    let setting = await Setting.findOne({ key });
    if (!setting && scope !== 'all') {
      setting = await Setting.findOne({ key: 'other_macs' });
    }
    const defaultOtherMacs = {
      necessary_macs: '',
      guest_macs: ''
    };
    let config = setting ? JSON.parse(JSON.stringify(setting.value)) : defaultOtherMacs;
    
    // Decode HTML slashes if any
    if (config.necessary_macs) config.necessary_macs = config.necessary_macs.replace(/&#x2F;/g, '/');
    if (config.guest_macs) config.guest_macs = config.guest_macs.replace(/&#x2F;/g, '/');

    return res.status(200).json(config);
  } catch (err) {
    console.error('Error fetching other MACs:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve other MAC configurations.' });
  }
};

// 18. Update Other MACs (Admin only - scoped by hostel)
exports.updateOtherMacs = async (req, res) => {
  const { necessary_macs, guest_macs, hostel } = req.body;
  const cleanNecessary = necessary_macs ? sanitizeInput(necessary_macs) : '';
  const cleanGuest = guest_macs ? sanitizeInput(guest_macs) : '';
  const scope = resolveHostelScope({
    ...req,
    query: { hostel: hostel || req.query.hostel }
  });
  const key = scope !== 'all' ? `other_macs_${scope}` : 'other_macs';

  try {
    const updated = await Setting.findOneAndUpdate(
      { key },
      {
        value: {
          necessary_macs: cleanNecessary,
          guest_macs: cleanGuest
        }
      },
      { new: true, upsert: true }
    );
    return res.status(200).json({ message: 'Other MAC addresses updated successfully.', config: updated.value });
  } catch (err) {
    console.error('Error updating other MACs:', err.message);
    return res.status(500).json({ message: 'Failed to update other MAC configurations.' });
  }
};

// 19. Download File Proxy (Bypasses browser CORS constraints and enforces direct download attachment)
exports.downloadFileProxy = (req, res) => {
  const fileUrl = req.query.url;
  if (!fileUrl) {
    return res.status(400).json({ message: 'URL query parameter is required.' });
  }

  const https = require('https');
  const http = require('http');
  const path = require('path');

  if (!fileUrl.startsWith('http://') && !fileUrl.startsWith('https://')) {
    return res.status(400).json({ message: 'Invalid URL scheme. Must be http or https.' });
  }

  const client = fileUrl.startsWith('https') ? https : http;

  const fetchAndPipe = (targetUrl) => {
    client.get(targetUrl, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        return fetchAndPipe(response.headers.location);
      }

      if (response.statusCode !== 200) {
        return res.status(response.statusCode).json({ message: `Failed to retrieve file from source. Status code: ${response.statusCode}` });
      }

      const filename = path.basename(targetUrl.split('?')[0]) || 'payment_qr.png';
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', response.headers['content-type'] || 'image/png');
      response.pipe(res);
    }).on('error', (err) => {
      console.error('Error fetching file for proxy:', err.message);
      res.status(500).json({ message: 'Failed to download file due to proxy stream error.' });
    });
  };

  fetchAndPipe(fileUrl);
};

// 20. Get Payment Configuration (Public)
exports.getPaymentConfig = async (req, res) => {
  try {
    const setting = await Setting.findOne({ key: 'payment_config' });
    const defaultUPI = process.env.PRIMENET_UPI_ID || '8260452263@okbizaxis';
    const defaultAmount = Number(process.env.PRIMENET_PAYMENT_AMOUNT) || 180;

    let config = {
      upi_id: defaultUPI,
      amount: defaultAmount,
      payee_name: 'PRIMENET',
      currency: 'INR',
      qr_code_url: 'assets/payment_qr.png'
    };

    if (setting && setting.value) {
      config = { ...config, ...setting.value };
    }

    // Standard upi://pay intent string
    const upiIntent = `upi://pay?pa=${encodeURIComponent(config.upi_id)}&pn=${encodeURIComponent(config.payee_name)}&am=${config.amount}&cu=${config.currency}`;

    return res.status(200).json({
      ...config,
      upi_intent: upiIntent
    });
  } catch (err) {
    console.error('Error fetching payment config:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve payment configuration.' });
  }
};

// 21. Look Up Payment Status (Public)
exports.getPaymentStatus = async (req, res) => {
  const { query } = req.params;
  if (!query) {
    return res.status(400).json({ message: 'Payment ID, Mobile number, or Student ID is required.' });
  }

  const cleanQuery = sanitizeInput(query).trim();
  try {
    const isObjectId = mongoose.Types.ObjectId.isValid(cleanQuery) && cleanQuery.length === 24;

    const student = await Student.findOne({
      $or: [
        ...(isObjectId ? [{ _id: cleanQuery }] : []),
        { payment_id: { $regex: new RegExp(`^${cleanQuery}$`, 'i') } },
        { mobile: cleanQuery },
        { college_roll_no: { $regex: new RegExp(`^${cleanQuery}$`, 'i') } }
      ]
    });

    if (!student) {
      return res.status(404).json({ message: 'No registration or payment record found matching the provided identifier.' });
    }

    return res.status(200).json({
      id: student._id.toString(),
      name: student.name,
      mobile: student.mobile,
      email: student.email,
      hostel_id: student.hostel_id,
      hostel_name: student.hostel_id === 'mahima' ? 'Mahima Chatrabash (New Hostel)' : 'Kapilash Chatrabash (Old Hostel)',
      room_number: student.room_number,
      room_type: student.room_type || '',
      college_roll_no: student.college_roll_no || '',
      payment_id: student.payment_id || `PN-PAY-${student._id.toString().slice(-6).toUpperCase()}`,
      payment_amount: student.payment_amount !== undefined ? student.payment_amount : 180,
      payment_status: student.payment_status || 'Unpaid',
      payment_method: student.payment_method || 'O',
      screenshot_url: student.screenshot_url || '',
      payment_rejection_reason: student.payment_rejection_reason || '',
      payment_verified_at: student.payment_verified_at || null,
      payment_verified_by: student.payment_verified_by || '',
      status: student.status,
      created_at: student.created_at
    });
  } catch (err) {
    console.error('Error fetching payment status:', err.message);
    return res.status(500).json({ message: 'Failed to look up payment status.' });
  }
};

// 22. Re-upload Payment Proof for Rejected Payments (Public)
exports.reuploadPaymentScreenshot = async (req, res) => {
  const { id } = req.params;
  const { screenshot_url } = req.body;

  if (!screenshot_url) {
    return res.status(400).json({ message: 'Screenshot URL is required.' });
  }

  const cleanQuery = sanitizeInput(id).trim();
  const cleanUrl = sanitizeUrl(screenshot_url);

  try {
    const isObjectId = mongoose.Types.ObjectId.isValid(cleanQuery) && cleanQuery.length === 24;
    const student = await Student.findOne({
      $or: [
        ...(isObjectId ? [{ _id: cleanQuery }] : []),
        { payment_id: { $regex: new RegExp(`^${cleanQuery}$`, 'i') } }
      ]
    });

    if (!student) {
      return res.status(404).json({ message: 'Student registration record not found.' });
    }

    student.screenshot_url = cleanUrl;
    student.payment_status = 'PENDING_VERIFICATION';
    student.status = 'Pending';
    student.payment_rejection_reason = '';
    student.payment_verified_at = null;
    student.payment_verified_by = '';
    await student.save();

    return res.status(200).json({
      message: 'Payment proof re-submitted successfully. Status updated to PENDING_VERIFICATION.',
      student: mapStudentDoc(student)
    });
  } catch (err) {
    console.error('Error re-uploading payment screenshot:', err.message);
    return res.status(500).json({ message: 'Failed to submit updated payment screenshot.' });
  }
};

// 23. Get Payment Verifications (Admin only - scoped by hostel)
exports.getPaymentVerifications = async (req, res) => {
  try {
    const scope = resolveHostelScope(req);
    let filter = {
      payment_method: 'O',
      screenshot_url: { $exists: true, $ne: '' }
    };

    if (scope !== 'all') {
      filter.hostel_id = scope;
    }

    const statusFilter = req.query.status;
    if (statusFilter && statusFilter !== 'All') {
      filter.payment_status = statusFilter;
    }

    const students = await Student.find(filter).sort({ created_at: -1 });
    const mapped = students.map(mapStudentDoc);

    // Prioritize PENDING_VERIFICATION first
    mapped.sort((a, b) => {
      if (a.payment_status === 'PENDING_VERIFICATION' && b.payment_status !== 'PENDING_VERIFICATION') return -1;
      if (a.payment_status !== 'PENDING_VERIFICATION' && b.payment_status === 'PENDING_VERIFICATION') return 1;
      return new Date(b.created_at) - new Date(a.created_at);
    });

    return res.status(200).json(mapped);
  } catch (err) {
    console.error('Error fetching payment verifications:', err.message);
    return res.status(500).json({ message: 'Failed to retrieve payment verifications.' });
  }
};

// 24. Verify Payment (Admin only - manual approve / reject)
exports.verifyPayment = async (req, res) => {
  const { id } = req.params;
  const { action, reason } = req.body;

  if (!action || !['APPROVE', 'REJECT'].includes(action)) {
    return res.status(400).json({ message: 'Action must be either APPROVE or REJECT.' });
  }

  try {
    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ message: 'Student registration record not found.' });
    }

    if (!canAccessStudent(req, student)) {
      return res.status(403).json({ 
        message: 'Forbidden: You do not have permission to manage students or payments in this hostel.' 
      });
    }

    const adminUsername = req.user ? req.user.username : 'admin';

    if (action === 'APPROVE') {
      student.payment_status = 'APPROVED';
      student.status = 'Accepted';
      student.payment_verified_at = new Date();
      student.payment_verified_by = adminUsername;
      student.payment_rejection_reason = '';
      await student.save();

      // Trigger student approval confirmation email
      const emailService = require('../utils/emailService');
      emailService.sendStudentApprovalEmail(student).catch(e => {
        console.error('[Approval Email Error]', e.message);
      });

      return res.status(200).json({
        message: 'Payment approved successfully. Student registration marked as Accepted and connection activated.',
        student: mapStudentDoc(student)
      });
    } else {
      const cleanReason = sanitizeInput(reason || 'Payment verification failed. Screenshot does not match bank records.');
      student.payment_status = 'REJECTED';
      student.status = 'Rejected';
      student.payment_rejection_reason = cleanReason;
      student.payment_verified_at = new Date();
      student.payment_verified_by = adminUsername;
      await student.save();

      return res.status(200).json({
        message: 'Payment marked as REJECTED. Student registration marked as Rejected.',
        student: mapStudentDoc(student)
      });
    }
  } catch (err) {
    console.error('Error verifying payment:', err.message);
    return res.status(500).json({ message: 'Failed to process payment verification.' });
  }
};

