require('dotenv').config();

const path = require('path');
const bodyParser = require('body-parser');
const fs = require('fs');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const Razorpay = require('razorpay');
const express = require('express');
const app = express();

const { init, all, get, run } = require('./db');
const { ensureAdminUser, login, authMiddleware } = require('./auth');
const {
  getSessionState,
  saveSessionState,
  createOrder,
  getRecentOrders,
  getOrderByCode,
  saveClientLead,
  saveCoachLead,
  getClientLeads,
  getCoachLeads,
  updateClientStatus,
  updateCoachStatus,
  getLeadStats
} = require('./services');
const { generateInvoicePdf } = require('./invoice');
const { syncProductsFromWebsite } = require('./scraper');

const PORT = process.env.PORT || 3000;

app.get('/', (_, res) => {
  res.send('MRCoach Fitness bot is running');
});

const BRAND_NAME = process.env.BRAND_NAME || 'MRCoach Fitness';
const BANK_NAME = process.env.BANK_NAME || 'Your Bank Name';
const BANK_ACC_NO = process.env.BANK_ACC_NO || '0000000000';
const BANK_IFSC = process.env.BANK_IFSC || 'ABCD0123456';

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

let razorpay = null;
if (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: RAZORPAY_KEY_ID,
    key_secret: RAZORPAY_KEY_SECRET
  });
}

app.use(bodyParser.json());

// serve invoices as static files
app.use('/invoices', express.static(path.join(__dirname, 'invoices')));

// ---- BOT STATE ----
let waClient = null;
let botStatus = 'DISCONNECTED';
let lastBotActivity = null;

// ---- PRODUCTS (from DB) ----
async function fetchProducts() {
  const rows = await all('SELECT * FROM products WHERE active = 1 AND stock > 0');
  return rows;
}

// ---- RAZORPAY PAYMENT LINK ----
async function createPaymentLink(order, orderCode) {
  if (!razorpay) {
    return `https://example.com/pay/${orderCode}`;
  }

  const amountPaise = Math.round(order.total * 100);
  const customerName = order.name || 'Customer';
  const description = `Order ${orderCode} via WhatsApp`;

  const options = {
    amount: amountPaise,
    currency: 'INR',
    accept_partial: false,
    reference_id: orderCode,
    description,
    customer: {
      name: customerName,
      contact: order.phone || '',
      email: order.email || ''
    },
    notify: {
      sms: true,
      email: false
    },
    reminder_enable: true,
    callback_url: 'https://mrcoach.fit/payment-callback',
    callback_method: 'get'
  };

  const pl = await razorpay.paymentLink.create(options);
  return pl.short_url || pl.link || pl.id;
}

// ---- SESSION HELPERS ----
async function loadSession(waId) {
  const fromDb = await getSessionState(waId);
  if (fromDb) return fromDb;
  const initial = { step: 'MAIN_MENU', cart: [], temp: {} };
  await saveSessionState(waId, initial);
  return initial;
}

async function saveSession(waId, state) {
  await saveSessionState(waId, state);
}

async function resetSession(waId) {
  const initial = { step: 'MAIN_MENU', cart: [], temp: {} };
  await saveSession(waId, initial);
}

// ---- BOT ----
function createClient() {
  const client = new Client({
    authStrategy: new LocalAuth({
      clientId: 'mrcoach-bot-session'
    }),
    puppeteer: {
      headless: true,
      handleSIGINT: false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions'
      ]
    }
  });

  client.on('qr', qr => {
    botStatus = 'LOADING';
    console.log('Scan this QR for', BRAND_NAME, 'bot:');
    qrcode.generate(qr, { small: true });
  });

  client.on('authenticated', () => {
    console.log('✅ Authenticated successfully!');
  });

  client.on('ready', () => {
    botStatus = 'CONNECTED';
    console.log('✅ WhatsApp bot connected AND ready!');
  });

  client.on('auth_failure', msg => {
    botStatus = 'DISCONNECTED';
    console.error('AUTH FAILURE:', msg);
  });

  client.on('disconnected', reason => {
    botStatus = 'DISCONNECTED';
    console.log('Bot disconnected:', reason);
  });

  client.on('message', msg => handleMessage(msg));

  return client;
}

async function startBot() {
  if (waClient) {
    console.log('Bot already running.');
    return;
  }
  waClient = createClient();
  botStatus = 'LOADING';
  console.log('Bot starting in 5 seconds...');
  setTimeout(() => {
    waClient.initialize();
  }, 5000);
}

async function stopBot() {
  if (!waClient) return;
  try {
    await waClient.destroy();
  } catch (e) {
    console.error('Error while stopping bot:', e);
  }
  waClient = null;
  botStatus = 'DISCONNECTED';
}

// ---- FAQ HANDLER ----
async function handleFaq(msg, lower) {
  const faqs = [
    {
      keywords: ['what is mr coach', 'what is mr. coach', 'about mrcoach'],
      answer: 'Mr. Coach is a platform where clients share their fitness or wellness requirements, and verified professionals like us connect directly to provide personalized guidance.'
    },
    {
      keywords: ['genuine', 'safe', 'middleman', 'middlemen'],
      answer: 'Yes, Mr. Coach is a verified platform with genuine client requests. There are no middlemen—clients connect directly with professionals.'
    },
    {
      keywords: ['get my contact', 'how did you get my number', 'how did you get my contact'],
      answer: 'You submitted your requirement on the Mr. Coach platform, and your request was shared with me as a verified coach.'
    },
    {
      keywords: ['pay', 'charges', 'free', 'cost'],
      answer: 'There are no charges to connect. You only pay if you choose to continue with training or consultation.'
    },
    {
      keywords: ['certified', 'verified', 'qualification'],
      answer: 'Yes, I am a certified professional. Only verified coaches are allowed to connect with clients through Mr. Coach.'
    },
    {
      keywords: ['how training', 'conducted', 'online', 'offline', 'hybrid'],
      answer: 'Training can be conducted based on your preference—online, offline, or a hybrid model.'
    },
    {
      keywords: ['results', 'expect', 'measurable'],
      answer: 'Based on your goals, I will provide a structured plan. With consistency, you can expect effective and measurable results.'
    },
    {
      keywords: ['why choose you', 'better than others'],
      answer: 'I provide personalized guidance, consistent support, and a plan tailored specifically to your goals—no generic programs.'
    },
    {
      keywords: ['how soon', 'when start', 'get started'],
      answer: 'We can get started immediately. We can begin with a quick consultation to understand your goals.'
    },
    {
      keywords: ['gym', 'better than gym'],
      answer: 'A gym provides access to equipment, but with personal coaching, you get structured guidance, accountability, and faster results.'
    },
    {
      keywords: ['charges', 'price', 'fee', 'cost', 'how much'],
      answer: 'Charges depend on your goals and plan type. I can suggest the best option after a quick consultation.'
    },
    {
      keywords: ['demo', 'trial', 'test'],
      answer: 'Yes, we can arrange a trial/demo session to help you understand the training approach.\nDemo Link: https://www.mrcoach.in/book-demo'
    },
    {
      keywords: ['no time', 'busy', 'schedule', 'don\'t have time'],
      answer: 'No problem. I can design a flexible plan that fits your schedule, even with limited time.'
    },
    {
      keywords: ['medical', 'condition', 'injury', 'disease', 'safe'],
      answer: 'Yes, I can customize your plan based on your condition to ensure safe and effective training.'
    },
    {
      keywords: ['diet', 'food', 'eat', 'meal plan', 'nutrition'],
      answer: 'Yes, I provide basic diet guidance along with training to support your results.'
    },
    {
      keywords: ['how many days', 'days per week', 'frequency'],
      answer: 'It depends on your goal, but typically 3–5 days per week is enough for good results.'
    },
    {
      keywords: ['how long', 'how many months', 'time', 'results'],
      answer: 'You can start noticing changes within a few weeks with proper consistency and guidance.'
    },
    {
      keywords: ['equipment', 'dumbbell', 'weights', 'gym kit'],
      answer: 'Not necessarily. I can design workouts with or without equipment based on your setup.'
    },
    {
      keywords: ['home', 'house', 'training at home'],
      answer: 'Yes, I offer home-based training plans and guidance as per your preference.'
    },
    {
      keywords: ['failed', 'tried before', 'gave up', 'back on track'],
      answer: 'That’s completely okay. With proper guidance and a structured plan, we can get you back on track.'
    }
  ];

  for (const faq of faqs) {
    if (faq.keywords.some(k => lower.includes(k))) {
      await msg.reply(faq.answer);
      return true;
    }
  }
  return false;
}

// ---- MESSAGE HANDLER ----
const lastProcessedTime = new Map();

async function handleMessage(msg) {
  const chatId = msg.from;

  // IMPORTANT: Anti-burst logic (Prevents triple messages from Instagram/Ads)
  const now = Date.now();
  if (lastProcessedTime.has(chatId) && (now - lastProcessedTime.get(chatId)) < 2000) {
    return;
  }
  lastProcessedTime.set(chatId, now);

  const text = (msg.body || '').trim();
  const lower = text.toLowerCase();

  lastBotActivity = new Date();

  if (chatId.endsWith('@broadcast')) return;
  if (chatId.endsWith('@g.us')) return; // Ignore Group Messages

  let session = await loadSession(chatId);

  if (['menu', 'main', 'start'].includes(lower)) {
    await resetSession(chatId);
    session = await loadSession(chatId);
    await welcomeAndMenu(msg);
    return;
  }

  if (lower === 'help') {
    await msg.reply(
      `*${BRAND_NAME} Help*\n\n` +
      'Type:\n' +
      '- "menu" to see options\n' +
      '- "order" to start a new order\n' +
      '- "talk" to chat with a human\n' +
      '- "cancel" to cancel current flow'
    );
    return;
  }

  if (lower === 'cancel') {
    await resetSession(chatId);
    await msg.reply('❌ Current flow cancelled. Type "menu" to start again.');
    return;
  }

  if (lower.startsWith('track ')) {
    const parts = lower.split(' ');
    const code = (parts[1] || '').toUpperCase();
    const order = await getOrderByCode(code);
    if (!order) {
      await msg.reply('Could not find an order with that ID. Please check and try again.');
    } else {
      await msg.reply(
        `*Order ${order.order_code}*\n` +
        `Status: ${order.status}\n` +
        `Total: ₹${order.total}\n` +
        `Placed on: ${order.created_at}\n\n` +
        `Thank you for ordering from ${BRAND_NAME}!`
      );
    }
    return;
  }

  const greetings = ['hi', 'hello', 'hey', 'hii', 'hai', 'start', 'menu', BRAND_NAME.toLowerCase()];
  const acknowledgments = ['thank you', 'thanks', 'ok', 'okay', 'thx'];

  const clientAdKeywords = [
    'client', 'cleint', 'coaching', 'fitness', 'demo', 'training', 'workout', 'gym', 'athlete',
    'personal trainer', 'online training', 'home training', 'physio', 'yoga',
    'nutrition', 'diet', 'weight loss', 'muscle build', 'exercise', 'rehab', 'wellness'
  ];
  const coachAdKeywords = [
    'coach', 'join', 'community', 'partner', 'certified', 'hiring', 'onboarding',
    'pro', 'staff', 'expert', 'professional', 'trainer registration', 'apply as coach',
    'freelance', 'job', 'certification'
  ];

  // Direct Ad Keyword Check
  if (clientAdKeywords.some(k => lower.includes(k)) && session.step === 'MAIN_MENU') {
    await handleRoleChoice(msg, session, '1');
    await saveSession(chatId, session);
    return;
  }

  if (coachAdKeywords.some(k => lower.includes(k)) && session.step === 'MAIN_MENU') {
    await handleRoleChoice(msg, session, '2');
    await saveSession(chatId, session);
    return;
  }

  // Flexible greeting check
  if (greetings.some(g => lower.includes(g))) {
    await welcomeAndMenu(msg);
    return;
  }

  if (acknowledgments.includes(lower)) {
    await resetSession(chatId);
    await msg.reply(`You're welcome! Let us know if you need anything else from *${BRAND_NAME}*. Have a great day! 💪`);
    return;
  }

  try {
    switch (session.step) {
      case 'MAIN_MENU':
        // Try FAQ first if it's not a direct role choice
        if (lower !== '1' && lower !== '2') {
          const handledFaq = await handleFaq(msg, lower);
          if (handledFaq) return;
        }
        await handleRoleChoice(msg, session, lower);
        break;
      case 'COLLECT_CLIENT_NAME_GENDER':
        await handleClientNameGender(msg, session, text);
        break;
      case 'COLLECT_CLIENT_SERVICE':
        await handleClientService(msg, session, lower);
        break;
      case 'COLLECT_CLIENT_SPEC':
        await handleClientSpec(msg, session, lower);
        break;
      case 'COLLECT_CLIENT_LOCATION':
        await handleClientLocation(msg, session, text);
        break;
      case 'COLLECT_COACH_NAME':
        await handleCoachName(msg, session, text);
        break;
      case 'COLLECT_COACH_CITY':
        await handleCoachCity(msg, session, text);
        break;
      case 'COLLECT_COACH_SPEC':
        await handleCoachSpec(msg, session, text);
        break;
      case 'COLLECT_COACH_EXP':
        await handleCoachExp(msg, session, text);
        break;
      case 'BROWSING_PRODUCTS':
        await handleProductSelection(msg, session, lower);
        break;
      case 'ADDING_QUANTITY':
        await handleQuantity(msg, session, lower);
        break;
      case 'CONFIRM_CART_OR_MORE':
        await handleCartDecision(msg, session, lower);
        break;
      case 'COLLECT_NAME':
        await handleName(msg, session, text);
        break;
      case 'COLLECT_ADDRESS':
        await handleAddress(msg, session, text);
        break;
      case 'COLLECT_PINCODE':
        await handlePincode(msg, session, text);
        break;
      case 'CHOOSE_PAYMENT':
        await handlePaymentChoice(msg, session, lower);
        break;
      case 'CONFIRM_PAYMENT':
        await handlePaymentConfirmation(msg, session, lower);
        break;
      default:
        await resetSession(chatId);
        await welcomeAndMenu(msg);
    }
    await saveSession(chatId, session);
  } catch (err) {
    console.error('Error handling message:', err);
    await resetSession(chatId);
    await msg.reply('⚠️ Sorry, something went wrong. Type "menu" to start again.');
  }
}

// ---- FLOW FUNCTIONS (menu-based) ----
async function welcomeAndMenu(msg) {
  const session = await loadSession(msg.from);
  session.step = 'MAIN_MENU';
  await saveSession(msg.from, session);

  await msg.reply(
    `👋 *Welcome to ${BRAND_NAME}!*` + '\n\n' +
    'India\'s Most Trusted Coaching Platform for athletes and fitness enthusiasts.\n\n' +
    'How would you like to proceed?\n' +
    '1. I am a *CLIENT* (Looking for coaching/services)\n' +
    '2. I am a *COACH* (Want to join/have queries)\n\n' +
    'Reply with 1 or 2.'
  );
}

async function handleRoleChoice(msg, session, lower) {
  if (lower === '1') {
    session.step = 'CLIENT_SERVICES';
    await msg.reply(
      '🌍 *Our World-Class Services*\n\n' +
      '🏋️ *Fitness*\n• Personal Training\n• Group Classes\n• Cardio Zones\n\n' +
      '🩺 *Physiotherapy*\n• Injury Rehabilitation\n• Sports Massage\n• Pain Management\n\n' +
      '🏅 *Sports Coaching*\n• Professional Coaching\n• Skill Development\n\n' +
      '🧘 *Yoga*\n• Hatha Yoga\n• Vinyasa Yoga\n• Meditation & Flexibility\n\n' +
      '💻 *Online Coaching*\n• Virtual Training\n• 24/7 App Support\n\n' +
      '🥗 *Nutrition*\n• Custom Meal Plans\n• Dietary Analysis\n\n' +
      '👉 *Book a Free Demo*\nhttps://www.mrcoach.in/book-demo'
    );
    await msg.reply('what is ur name?\n\nPlease select your Gender: Male Female Other');
    session.step = 'COLLECT_CLIENT_NAME_GENDER';
  } else if (lower === '2') {
    session.step = 'COLLECT_COACH_NAME';
    const promoPath = path.join(__dirname, 'Whatsapp dm poster.png');
    const coachMsg = `🏋️ *Welcome to ${BRAND_NAME}*\n\n` +
      'Are you a *Certified Fitness Coach / Physiotherapist / Yoga Trainer / Sports Coach / Dietitian / Massage Therapist?*\n\n' +
      'If yes, please:\n\n' +
      '1️⃣ Download the Mr.Coach App – [ https://play.google.com/store/apps/details?id=com.mrcoach.pro ]\n\n' +
      '2️⃣ Join our Coaches WhatsApp Community – [ https://chat.whatsapp.com/F1cDrGmE8VhHNHbamTO0Me ]\n\n' +
      '3️⃣ Watch the Tutorial Videos on YouTube – [ https://youtu.be/awQgQpxhwc0?si=dCzObleqSY97JI1k ]\n\n' +
      '4️⃣ Start accessing client leads.\n\n' +
      'Our Mr.Coach Team will guide you further. 💪📲';

    if (fs.existsSync(promoPath)) {
      const media = MessageMedia.fromFilePath(promoPath);
      await waClient.sendMessage(msg.from, media, { caption: coachMsg });
    } else {
      await msg.reply(coachMsg);
    }
  } else {
    // If it's not 1 or 2, and wasn't an FAQ (checked in handleMessage), prompt them
    await msg.reply('Please reply with 1 for CLIENT or 2 for COACH.');
  }
}

async function handleClientNameGender(msg, session, text) {
  if (!text || text.length < 2) {
    await msg.reply('Please enter your name and gender.');
    return;
  }

  // Try to parse name and gender if sent together
  const genderRegex = /(male|female|other)/i;
  const match = text.match(genderRegex);

  if (match) {
    session.temp.clientGender = match[0].charAt(0).toUpperCase() + match[0].slice(1).toLowerCase();
    session.temp.clientName = text.replace(genderRegex, '').replace(/[, ]+$/, '').trim();
  } else {
    session.temp.clientName = text.trim();
    session.temp.clientGender = '-'; // Default if not found
  }

  session.step = 'COLLECT_CLIENT_SERVICE';
  await msg.reply(
    `Nice to meet you, ${session.temp.clientName}!\n\n` +
    'Please select your service: Home Training or Online Training'
  );
}

async function handleClientService(msg, session, lower) {
  if (lower.includes('home')) session.temp.clientService = 'Home Training';
  else if (lower.includes('online')) session.temp.clientService = 'Online Training';
  else {
    await msg.reply('Please select: Home Training or Online Training');
    return;
  }

  session.step = 'COLLECT_CLIENT_SPEC';
  await msg.reply(
    'Great choice! To help match you with the best professional, please choose your specialization:\n\n' +
    '• Alternative Therapy\n' +
    '• Diet & Nutrition\n' +
    '• Fitness Training\n' +
    '• Massage & Recovery\n' +
    '• Mental Fitness Coaching\n' +
    '• Physiotherapy & Rehab\n' +
    '• Sports Coaching\n' +
    '• Yoga & Mental Wellness'
  );
}

async function handleClientSpec(msg, session, lower) {
  session.temp.clientSpec = msg.body.trim();
  session.step = 'COLLECT_CLIENT_LOCATION';
  await msg.reply(
    'Great! Could you please share your location details?\n\n' +
    '• Area:\n' +
    '• Pincode:'
  );
}

async function handleClientLocation(msg, session, text) {
  if (!text || text.length < 2) {
    await msg.reply('Please enter your location.');
    return;
  }
  const pincodeMatch = text.match(/\b\d{6}\b/);
  const pincode = pincodeMatch ? pincodeMatch[0] : '-';
  const locationClean = text.replace(pincodeMatch ? pincodeMatch[0] : '', '').trim();

  session.temp.pincode = pincode;
  session.temp.clientLocation = locationClean || text.trim();

  // Save Client Lead
  try {
    const contact = await msg.getContact();
    const phone = contact.number || msg.from.split('@')[0];

    await saveClientLead(msg.from, {
      name: session.temp.clientName,
      gender: session.temp.clientGender,
      service_type: session.temp.clientService,
      specialization: session.temp.clientSpec,
      phone: phone,
      location: session.temp.clientLocation,
      pincode: session.temp.pincode,
      goal: '-' // Goal step removed
    });
  } catch (err) {
    console.error('Error saving client lead:', err);
  }

  await msg.reply(
    '✅ Thank you for your time.\n\n' +
    'We look forward to assisting you in reaching your goals.'
  );

  // Reset session
  session.step = 'MAIN_MENU';
  session.temp = {};
  session.cart = [];
}

async function handleCoachName(msg, session, text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  // If user provided a multi-line blob (at least 3 lines), parse it all at once
  if (lines.length >= 3) {
    session.temp.coachName = lines[0].replace(/^(Name|Full Name)[\s:]*/i, '') || 'Unknown';
    session.temp.coachCity = lines[1].replace(/^(City|Location)[\s:]*/i, '') || '-';
    session.temp.coachSpec = lines[2].replace(/^(Specialization|Spec)[\s:]*/i, '') || '-';
    session.temp.coachExp = lines[3] ? lines[3].replace(/^(Experience|Exp)[ \w()]*[\s:]*/i, '') : '-';

    // Move directly to the final handling logic
    return await handleCoachExp(msg, session, session.temp.coachExp);
  }

  // Otherwise, proceed with step-by-step
  if (!text || text.length < 2) {
    await msg.reply('Please provide your full name:');
    return;
  }
  session.temp.coachName = text.trim();
  session.step = 'COLLECT_COACH_CITY';
  await saveSession(msg.from, session);
  await msg.reply(`Nice to meet you, ${session.temp.coachName}! Which *City* are you located in?`);
}

async function handleCoachCity(msg, session, text) {
  if (!text || text.length < 2) {
    await msg.reply('Please provide your city:');
    return;
  }
  session.temp.coachCity = text.trim();
  session.step = 'COLLECT_COACH_SPEC';
  await saveSession(msg.from, session);
  await msg.reply('What is your *Specialization*? (e.g., Fitness Coach, Yoga Trainer, Physio)');
}

async function handleCoachSpec(msg, session, text) {
  if (!text || text.length < 2) {
    await msg.reply('Please provide your specialization:');
    return;
  }
  session.temp.coachSpec = text.trim();
  session.step = 'COLLECT_COACH_EXP';
  await saveSession(msg.from, session);
  await msg.reply('How many years of *Experience* do you have?');
}

async function handleCoachExp(msg, session, text) {
  if (!text || text.length < 1) {
    await msg.reply('Please provide your years of experience:');
    return;
  }
  session.temp.coachExp = text.trim();

  // Save Coach Lead
  try {
    const contact = await msg.getContact();
    const phone = contact.number || msg.from.split('@')[0];

    await saveCoachLead(msg.from, {
      name: session.temp.coachName,
      phone: phone,
      city: session.temp.coachCity,
      specialization: session.temp.coachSpec,
      experience: session.temp.coachExp
    });
  } catch (err) {
    console.error('Error saving coach lead:', err);
  }

  const imagePath = path.join(__dirname, 'coach_onboarding.jpeg');
  if (fs.existsSync(imagePath)) {
    const media = MessageMedia.fromFilePath(imagePath);
    await msg.reply(media, null, {
      caption:
        'Register on *MR.COACH PRO* in 4 Easy Steps\n\n' +
        '1) Download\n' +
        '2) Sign Up\n' +
        '3) Complete Profile\n' +
        '4) Start Getting Clients\n\n' +
        `Wishing you success with ${BRAND_NAME}\n\n` +
        'https://play.google.com/store/apps/details?id=com.mrcoach.pro'
    });
  } else {
    // Fallback if image is missing
    await msg.reply(
      `Register on *${BRAND_NAME} PRO* in 4 Easy Steps\n\n` +
      '1) Download: https://play.google.com/store/apps/details?id=com.mrcoach.pro\n' +
      '2) Sign Up\n' +
      '3) Complete Profile\n' +
      '4) Start Getting Clients\n\n' +
      `Wishing you success with ${BRAND_NAME}`
    );
  }

  // Reset session locally so it's saved correctly at the end of handleMessage
  session.step = 'MAIN_MENU';
  session.temp = {};
  session.cart = [];
}

async function handleOffersMenu(msg, session, lower) {
  if (lower === '1') {
    session.step = 'BROWSING_PRODUCTS';
    await showProducts(msg);
  } else if (lower === '2') {
    session.step = 'MAIN_MENU';
    await sendMainMenu(msg);
  } else {
    await msg.reply('Reply 1 to see products or 2 to go back to main menu.');
  }
}

async function showProducts(msg) {
  const products = await fetchProducts();
  if (!products.length) {
    await msg.reply('Currently no programs are available. Please try again later.');
    return;
  }
  let text = '*Available Programs*\n\n';
  products.forEach((p, idx) => {
    text += `${idx + 1}. *${p.name}* (${p.id}) – ₹${p.price}\n`;
  });
  text += '\nReply with the number (1, 2, 3, ...).';

  await msg.reply(text);
  const session = await loadSession(msg.from);
  session.step = 'BROWSING_PRODUCTS';
  session.temp.productList = products;
  await saveSession(msg.from, session);
}

async function handleProductSelection(msg, session, lower) {
  const products = session.temp.productList || await fetchProducts();
  const idx = parseInt(lower, 10) - 1;

  if (isNaN(idx) || idx < 0 || idx >= products.length) {
    await msg.reply('Please reply with a valid number from the list.');
    await showProducts(msg);
    return;
  }

  const chosen = products[idx];
  session.temp.selectedProduct = chosen;
  session.step = 'ADDING_QUANTITY';

  await msg.reply(
    `You chose *${chosen.name}* (₹${chosen.price} per piece).\n\n` +
    'Choose quantity:\n' +
    '1. 10 pcs\n' +
    '2. 25 pcs\n' +
    '3. 50 pcs\n' +
    '4. Custom quantity (type your own number)'
  );
}

async function handleQuantity(msg, session, lower) {
  let qty;
  if (lower === '1') qty = 1;
  else if (lower === '2') qty = 3;
  else if (lower === '3') qty = 6;
  else {
    qty = parseInt(lower, 10);
    if (isNaN(qty) || qty <= 0) {
      await msg.reply('Please choose 1, 2, 3 or type a valid number for months.');
      return;
    }
  }

  const product = session.temp.selectedProduct;
  const lineTotal = product.price * qty;

  session.cart.push({
    productId: product.id,
    name: product.name,
    qty,
    price: product.price,
    lineTotal
  });

  session.temp.selectedProduct = null;
  session.step = 'CONFIRM_CART_OR_MORE';

  let cartText = '*Summary*\n\n';
  let total = 0;
  for (const item of session.cart) {
    total += item.lineTotal;
    cartText += `${item.name} (${item.qty} Months) = ₹${item.lineTotal}\n`;
  }
  cartText += `\n*Total:* ₹${total}\n\n`;
  cartText +=
    'What next?\n' +
    '1. Add more programs\n' +
    '2. Proceed to enrollment\n' +
    '3. Cancel\n\n' +
    'Reply with 1, 2, or 3.';

  await msg.reply(cartText);
}

async function handleCartDecision(msg, session, lower) {
  if (lower === '1') {
    session.step = 'BROWSING_PRODUCTS';
    await showProducts(msg);
  } else if (lower === '2') {
    if (!session.cart.length) {
      await msg.reply('Your cart is empty. Type "menu" to start again.');
      session.step = 'MAIN_MENU';
      session.temp = {};
      session.cart = [];
      return;
    }
    session.step = 'COLLECT_NAME';
    await msg.reply('Please type your *full name* for enrollment.');
  } else if (lower === '3') {
    await msg.reply('Order cancelled. Type "menu" to start again anytime.');
    session.step = 'MAIN_MENU';
    session.temp = {};
    session.cart = [];
  } else {
    await msg.reply('Please reply with 1 to add more, 2 to checkout, or 3 to cancel.');
  }
}

async function handleName(msg, session, text) {
  if (!text || text.length < 2) {
    await msg.reply('Please enter a valid name.');
    return;
  }
  session.temp.name = text.trim();
  session.step = 'COLLECT_ADDRESS';
  await msg.reply('Please type your *full delivery address* (door no, street, area, city).');
}

async function handleAddress(msg, session, text) {
  if (!text || text.length < 5) {
    await msg.reply('Please enter a bit more detailed address.');
    return;
  }
  session.temp.address = text.trim();
  session.step = 'COLLECT_PINCODE';
  await msg.reply('Please type your *pincode* (numbers only).');
}

async function handlePincode(msg, session, text) {
  const pin = text.replace(/\D/g, '');
  if (pin.length < 4) {
    await msg.reply('Please enter a valid pincode.');
    return;
  }
  session.temp.pincode = pin;
  session.step = 'CHOOSE_PAYMENT';

  let total = 0;
  for (const item of session.cart) total += item.lineTotal;

  await msg.reply(
    `*Order Summary*\n` +
    `Name: ${session.temp.name}\n` +
    `Address: ${session.temp.address}\n` +
    `Pincode: ${session.temp.pincode}\n\n` +
    `Items: ${session.cart.length}\n` +
    `Total: ₹${total}\n\n` +
    'Choose payment method:\n' +
    '1️⃣ UPI / Payment Link\n' +
    '2️⃣ Bank transfer\n\n' +
    'Reply with 1 or 2.'
  );
}

async function handlePaymentChoice(msg, session, lower) {
  if (lower === '1') {
    session.temp.paymentMethod = 'UPI_LINK';
  } else if (lower === '2') {
    session.temp.paymentMethod = 'BANK_TRANSFER';
  } else {
    await msg.reply('Reply 1 for UPI/Payment Link or 2 for Bank Transfer.');
    return;
  }

  let total = 0;
  for (const item of session.cart) total += item.lineTotal;

  session.step = 'CONFIRM_PAYMENT';
  await msg.reply(
    `You chose *${session.temp.paymentMethod === 'UPI_LINK' ? 'UPI / Payment Link' : 'Bank Transfer'}*.\n` +
    `Your payable amount will be around *₹${total}*.\n\n` +
    'Reply *confirm* to get payment details or *cancel* to cancel this order.'
  );
}

async function handlePaymentConfirmation(msg, session, lower) {
  if (lower !== 'confirm') {
    await msg.reply('Order not confirmed. Type "confirm" to proceed or "cancel" to cancel.');
    return;
  }

  let total = 0;
  for (const item of session.cart) total += item.lineTotal;

  const contact = await msg.getContact();
  const phoneRaw = contact.number || msg.from.split('@')[0];

  const orderData = {
    items: session.cart,
    total,
    paymentMethod: session.temp.paymentMethod,
    address: session.temp.address,
    pincode: session.temp.pincode,
    name: session.temp.name,
    phone: phoneRaw
  };

  const { order, orderCode } = await createOrder(orderData, msg.from);

  if (order.payment_method === 'UPI_LINK') {
    const link = await createPaymentLink(orderData, orderCode);
    await msg.reply(
      '*Payment Link (UPI / Card / Netbanking)*\n\n' +
      `Order ID: ${orderCode}\n` +
      `Amount: ₹${order.total}\n` +
      `Pay here: ${link}\n\n` +
      'After payment, reply "paid" with a screenshot for faster confirmation.'
    );
  } else {
    await msg.reply(
      '*Bank Transfer Details*\n\n' +
      `Order ID: ${orderCode}\n` +
      `Account Name: ${BRAND_NAME}\n` +
      `Bank: ${BANK_NAME}\n` +
      `A/C No: ${BANK_ACC_NO}\n` +
      `IFSC: ${BANK_IFSC}\n` +
      `Amount: ₹${order.total}\n\n` +
      'After transfer, reply "paid" with transaction reference.'
    );
  }

  // Reset session locally so it's saved correctly at the end of handleMessage
  session.step = 'MAIN_MENU';
  session.temp = {};
  session.cart = [];
}

// ---- ADMIN ROUTES ----
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body || {};
  const token = await login(email, password);
  if (!token) return res.status(401).json({ error: 'Invalid credentials' });
  res.json({ token });
});

app.get('/api/status', authMiddleware, (req, res) => {
  res.json({ status: botStatus, hasClient: !!waClient });
});

app.get('/api/orders', authMiddleware, async (req, res) => {
  const orders = await getRecentOrders(50);
  res.json({ orders });
});

// Update order status + tracking + invoice + notify
app.post('/api/orders/update-status', authMiddleware, async (req, res) => {
  try {
    const { orderCode, status, trackingCode, notify } = req.body || {};
    if (!orderCode || !status) {
      return res.status(400).json({ error: 'orderCode and status are required' });
    }

    const orderRow = await get(
      `SELECT o.*, c.wa_id, c.phone as customer_phone
       FROM orders o
       JOIN customers c ON o.customer_id = c.id
       WHERE o.order_code = ?`,
      [orderCode]
    );
    if (!orderRow) {
      return res.status(404).json({ error: 'Order not found' });
    }

    await run(
      'UPDATE orders SET status = ?, tracking_code = ? WHERE order_code = ?',
      [status, trackingCode || null, orderCode]
    );

    const updated = await get(
      `SELECT o.*, c.wa_id, c.phone as customer_phone
       FROM orders o
       JOIN customers c ON o.customer_id = c.id
       WHERE o.order_code = ?`,
      [orderCode]
    );

    // Invoice generation + send when CONFIRMED
    if (status === 'CONFIRMED') {
      const invoiceNo = updated.invoice_no || `INV-${updated.id}`;
      let invoicePath = updated.invoice_pdf
        ? path.join(__dirname, updated.invoice_pdf.replace('/invoices/', 'invoices/'))
        : null;

      if (!invoicePath || !fs.existsSync(invoicePath)) {
        try {
          invoicePath = await generateInvoicePdf(orderCode, invoiceNo);
          const relPath = '/invoices/' + path.basename(invoicePath);
          await run(
            'UPDATE orders SET invoice_no = ?, invoice_pdf = ? WHERE order_code = ?',
            [invoiceNo, relPath, orderCode]
          );
          updated.invoice_no = invoiceNo;
          updated.invoice_pdf = relPath;
        } catch (e) {
          console.error('Invoice generation failed:', e);
        }
      }

      if (invoicePath && waClient && botStatus === 'CONNECTED') {
        try {
          const pdfBuffer = fs.readFileSync(invoicePath);
          const base64 = pdfBuffer.toString('base64');
          const media = new MessageMedia('application/pdf', base64, `${orderCode}.pdf`);
          const chatId = updated.wa_id || (updated.customer_phone + '@c.us');
          await waClient.sendMessage(chatId, media);
        } catch (e) {
          console.error('Failed to send invoice PDF:', e);
        }
      }
    }

    // Status text notification
    if (notify && waClient && botStatus === 'CONNECTED') {
      const chatId = updated.wa_id || (updated.customer_phone + '@c.us');
      let msgText =
        `*${BRAND_NAME} – Order Update*\n\n` +
        `Order ID: ${updated.order_code}\n` +
        `Status: ${updated.status}\n`;

      if (trackingCode) {
        msgText += `Tracking ID: ${trackingCode}\n`;
      }

      msgText += '\nThank you for choosing MRCoach Fitness!';

      try {
        await waClient.sendMessage(chatId, msgText);
      } catch (e) {
        console.error('Failed to send WhatsApp notification:', e);
      }
    }

    res.json({ ok: true, order: updated });
  } catch (err) {
    console.error('Update status error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Status API
app.get('/api/status', authMiddleware, (req, res) => {
  res.json({
    status: botStatus,
    lastActive: lastBotActivity ? lastBotActivity.toISOString() : null
  });
});

// Leads API
app.get('/api/leads/clients', authMiddleware, async (req, res) => {
  try {
    const leads = await getClientLeads();
    res.json({ ok: true, leads });
  } catch (err) {
    console.error('Fetch client leads error:', err);
    res.status(500).json({ error: 'Failed to fetch client leads' });
  }
});

app.get('/api/leads/coaches', authMiddleware, async (req, res) => {
  try {
    const leads = await getCoachLeads();
    res.json({ ok: true, leads });
  } catch (err) {
    console.error('Fetch coach leads error:', err);
    res.status(500).json({ error: 'Failed to fetch coach leads' });
  }
});

app.post('/api/leads/clients/update-status', authMiddleware, async (req, res) => {
  try {
    const { id, status } = req.body;
    await updateClientStatus(id, status);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update client status' });
  }
});

app.post('/api/leads/coaches/update-status', authMiddleware, async (req, res) => {
  try {
    const { id, status } = req.body;
    await updateCoachStatus(id, status);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update coach status' });
  }
});

// Reports API (Summary Stats)
app.get('/api/reports/summary', authMiddleware, async (req, res) => {
  try {
    const stats = await getLeadStats();
    res.json({ ok: true, stats });
  } catch (err) {
    console.error('Reports error:', err);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// Product sync from website
app.post('/api/products/sync', authMiddleware, async (req, res) => {
  try {
    const count = await syncProductsFromWebsite();
    res.json({ ok: true, count });
  } catch (e) {
    console.error('Product sync failed:', e);
    res.status(500).json({ error: 'Failed to sync products' });
  }
});

app.post('/api/start', authMiddleware, async (req, res) => {
  await startBot();
  res.json({ ok: true, status: botStatus });
});

app.post('/api/stop', authMiddleware, async (req, res) => {
  await stopBot();
  res.json({ ok: true, status: botStatus });
});

// ---- INIT EVERYTHING ----
(async () => {
  try {
    await init();
    await ensureAdminUser();

    app.listen(PORT, () => {
      console.log(`HTTP dashboard listening on http://localhost:${PORT}/admin`);
    });

    startBot();
  } catch (err) {
    console.error('Fatal init error:', err);
    process.exit(1);
  }
})();
